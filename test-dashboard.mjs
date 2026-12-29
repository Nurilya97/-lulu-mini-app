import { financeMonth, projectSnapshot } from "./test-snapshot-projection.mjs";

const API_BASE = "https://ihmmpqreojozglozfznc.supabase.co/functions/v1/mini-app-test";
const REFRESH_INTERVAL_MS = 15000;

class RequestError extends Error {
  constructor(status, code, reference) {
    super(code || "request_failed");
    this.status = status;
    this.code = code;
    this.reference = reference;
  }
}

export function createTestClient({ fetcher = fetch } = {}) {
  let session = null;
  let expiresAt = 0;

  async function post(route, contentType, body, signal) {
    const response = await fetcher(`${API_BASE}/${route}`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      body,
      signal,
    });
    const payload = await response.json();
    if (!response.ok) throw new RequestError(response.status, payload?.error, payload?.request_reference);
    return payload;
  }

  function clear() {
    session = null;
    expiresAt = 0;
  }

  return {
    clear,
    expiresAt: () => expiresAt,
    async authenticate(initData, signal) {
      clear();
      const payload = await post("session", "application/json", JSON.stringify({ init_data: initData }), signal);
      if (payload.environment !== "test" || typeof payload.snapshot_enabled !== "boolean" ||
          typeof payload.session !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(payload.session) ||
          !Number.isSafeInteger(payload.expires_at) || payload.expires_at * 1000 <= Date.now()) {
        throw new RequestError(503, "invalid_response");
      }
      if (signal?.aborted) return false;
      session = payload.session;
      expiresAt = payload.expires_at * 1000;
      return payload.snapshot_enabled;
    },
    async snapshot(signal) {
      if (!session || Date.now() >= expiresAt) {
        clear();
        throw new RequestError(401, "invalid_session");
      }
      return projectSnapshot(await post("snapshot", "text/plain", session, signal));
    },
  };
}

function failureMessage(error) {
  if (error.code === "test_not_configured") return "Тестовый вход пока не настроен.";
  if (error.status === 403) return "У этой учётной записи нет доступа к тестовому пульту.";
  if (error.status === 401) return "Сеанс завершён. Заново откройте приложение через бота.";
  if (error.status === 429) return "Слишком много попыток. Попробуйте через минуту.";
  return "Тестовый пульт временно недоступен.";
}

const money = amount => amount.toLocaleString("ru-RU") + " ₸";
const yyyyMm = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Almaty", year: "numeric", month: "2-digit",
  }).formatToParts();
  return parts.find(part => part.type === "year").value + "-" + parts.find(part => part.type === "month").value;
};

export function createTestDashboard(React) {
  const E = React.createElement;

  function card(key, name, lines, right) {
    return E("article", { key, className: "detail" },
      E("div", { className: "spread" }, E("strong", null, name), right && E("span", null, right)),
      ...lines.filter(Boolean).map((line, index) => E("p", { key: index }, line)),
    );
  }

  const views = {
    "Заказы": model => model.orders.map(order => card(
      order.id, "№ " + order.number,
      [order.sourceStatus, order.customer, [order.date, order.time?.slice(0, 5), order.method].filter(Boolean).join(" · "),
        ...order.items.map(item => [item.name ?? item.sku, item.flavor, item.quantity + " шт."].filter(Boolean).join(" · "))],
      money(order.total),
    )),
    "Каталог": model => model.catalog.map(item => card(
      item.sku, item.name, [item.sourceStatus, item.flavors.join(", "), item.composition],
      (item.priceFrom ? "от " : "") + money(item.price),
    )),
    "Упаковка": model => model.inventory.map(item => card(
      item.id, item.name, ["Остаток по учёту " + item.stock + " шт.", "Зарезервировано " + item.reserved + " шт."],
    )),
  };

  return class TestDashboard extends React.Component {
    constructor(props) {
      super(props);
      this.client = createTestClient();
      this.state = { model: null, message: "Проверяем вход через Telegram…", view: "Заказы", month: yyyyMm() };
    }

    componentDidMount() {
      document.addEventListener("visibilitychange", this.onVisible);
      void this.request(true);
    }

    componentWillUnmount() {
      this.unmounted = true;
      document.removeEventListener("visibilitychange", this.onVisible);
      clearTimeout(this.refreshTimer);
      clearTimeout(this.expiryTimer);
      this.active?.abort();
      this.client.clear();
    }

    onVisible = () => {
      if (!document.hidden && this.client.expiresAt()) void this.request(false);
    };

    lock(message) {
      this.client.clear();
      clearTimeout(this.refreshTimer);
      clearTimeout(this.expiryTimer);
      this.active?.abort();
      this.setState({ model: null, message });
    }

    async request(authenticate) {
      if (this.active || (!authenticate && document.hidden)) return;
      clearTimeout(this.refreshTimer);
      const controller = new AbortController();
      this.active = controller;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10000);
      let scheduleRefresh = false;

      try {
        if (authenticate) {
          const initData = window.Telegram?.WebApp?.initData;
          if (typeof initData !== "string" || !initData) {
            this.setState({ message: "Откройте приложение через Telegram-бота." });
            return;
          }

          const enabled = await this.client.authenticate(initData, controller.signal);
          if (controller.signal.aborted) return;
          if (!enabled) {
            this.client.clear();
            this.setState({ message: "Вход подтверждён. Чтение тестовой базы пока выключено." });
            return;
          }
          this.expiryTimer = setTimeout(
            () => this.lock("Сеанс завершён. Заново откройте приложение через бота."),
            Math.max(0, this.client.expiresAt() - Date.now()),
          );
        }

        const model = await this.client.snapshot(controller.signal);
        if (!controller.signal.aborted) {
          this.setState({ model, message: "" });
          scheduleRefresh = true;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error.code === "approval_required" && /^[a-f0-9]{32}$/.test(error.reference ?? "")) {
          this.setState({
            model: null,
            message: "Telegram подтвердил вход. Скопируйте номер заявки в чат, где подключаете пульт.",
            reference: error.reference,
          });
          return;
        }
        this.setState({ model: null, message: failureMessage(error) });
        if (error.status === 401 || error.status === 403 || error.code === "snapshot_disabled") {
          this.lock(failureMessage(error));
        } else {
          scheduleRefresh = this.client.expiresAt() > Date.now();
        }
      } finally {
        clearTimeout(timeout);
        if (timedOut && !this.unmounted) {
          this.setState({ model: null, message: "Тестовый пульт временно недоступен." });
          scheduleRefresh = this.client.expiresAt() > Date.now();
        }
        this.active = null;
        if (scheduleRefresh && !document.hidden && !this.unmounted) {
          this.refreshTimer = setTimeout(() => void this.request(false), REFRESH_INTERVAL_MS);
        }
      }
    }

    finance(model) {
      const report = financeMonth(model, this.state.month);
      const orders = new Map(model.orders.map(order => [order.id, order.number]));
      return [
        E("div", { key: "month", className: "detail" },
          E("label", { htmlFor: "test-finance-month" }, "Месяц"),
          E("input", { id: "test-finance-month", type: "month", className: "action-select", value: this.state.month,
            onChange: event => {
              if (/^\d{4}-(0[1-9]|1[0-2])$/.test(event.target.value)) this.setState({ month: event.target.value });
            } }),
          E("p", null, "Выручка с учётом возвратов " + money(report.net)),
        ),
        ...report.rows.map((row, index) => card(
          index, "№ " + orders.get(row.orderId), [row.date, row.kind === "refund" ? "Возврат" : "Оплата"], money(row.amount),
        )),
      ];
    }

    render() {
      const { model, view, message, reference } = this.state;
      const tabs = [...Object.keys(views), "Финансы"];
      const rows = !model ? [] : view === "Финансы" ? this.finance(model) : views[view](model);
      return E("main", null, E("div", { className: "screen" },
        E("div", { className: "heading" },
          E("button", { className: "back", onClick: this.props.onBack }, "‹ Настройки"),
          E("h1", null, "Тестовый пульт"),
          E("p", { className: "hint" }, "Только чтение"),
        ),
        message && E("div", { className: "detail", role: "status" },
          E("p", null, message),
          reference && E("code", { style: { overflowWrap: "anywhere", userSelect: "text" } }, reference),
        ),
        model && E("div", { className: "chips" }, tabs.map(tab => E("button", {
          key: tab, className: tab === view ? "active" : "", "aria-pressed": tab === view,
          onClick: () => this.setState({ view: tab }),
        }, tab))),
        model && E("div", { className: "cards" }, rows.length ? rows : E("div", { className: "empty" }, "Нет записей")),
      ));
    }
  };
}
