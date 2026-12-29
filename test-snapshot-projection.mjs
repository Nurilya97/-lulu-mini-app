// Provider-independent read-only projection for Lulu Mini App.
// Input: verified backend API v1 TEST snapshot. This is NOT an authorization layer.
// Never use the output to drive mutations, reserve stock, or derive available production capacity.
const ensure=(ok,message)=>{if(!ok)throw new Error(message)};
const textValue=(v,label)=>{ensure(typeof v==='string'&&v.trim().length>0,label);return v};
const integer=(v,label,min=0)=>{ensure(Number.isSafeInteger(v)&&v>=min,label);return v};
const list=(v,label)=>{ensure(Array.isArray(v),label);return v};
const date=(v,label)=>{if(v===null)return null;ensure(typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v),label);const d=new Date(v+'T00:00:00Z');ensure(Number.isFinite(+d)&&d.toISOString().slice(0,10)===v,label);return v};
const businessDate=v=>{if(v===null)return null;ensure(typeof v==='string'&&/T| /.test(v)&&/(Z|[+-]\d{2}(?::?\d{2})?)$/.test(v),'Timestamp missing offset');const ms=Date.parse(v);ensure(Number.isFinite(ms),'Invalid timestamp');const f=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Almaty',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(ms);const part=t=>f.find(p=>p.type===t).value;return part('year')+'-'+part('month')+'-'+part('day')};
const unique=(rows,key,label)=>{const seen=new Set();for(const r of rows){const k=textValue(r[key],label);ensure(!seen.has(k),'Duplicate '+label);seen.add(k);}return seen};
const archiveStatus={'Выполнен':'done','Отменён':'cancelled','Возврат':'refunded'};
const knownPaymentKinds=new Set(['payment','refund']);
const knownPaymentStates=new Set(['verified','rejected','pending']);
function projectSnapshot(s){
 ensure(s&&s.api_version==='1'&&s.environment==='test'&&s.read_only===true&&s.capacity_model==='legacy_units','Unsupported or non-test snapshot');
 const catalog=list(s.catalog,'catalog').map(p=>({sku:textValue(p.sku,'SKU'),name:textValue(p.name,'product name'),category:p.category??null,price:integer(p.price_kzt,'price'),weight:p.weight_g??null,packagingId:p.packaging_id??null,composition:p.ingredients??null,sourceStatus:textValue(p.sale_status,'sale status'),flavors:list(p.flavors,'flavors').map(f=>textValue(f,'flavor')),minQty:integer(p.min_qty,'minimum',1),pairPrice:p.pair_price_kzt===null?null:integer(p.pair_price_kzt,'pair price'),priceFrom:p.price_from===true}));
 unique(catalog,'sku','SKU');
 const orders=list(s.orders,'orders').map(o=>{
  const items=list(o.items,'items').map(l=>({sku:textValue(l.sku,'item SKU'),name:l.name??null,flavor:l.flavor??null,quantity:integer(l.quantity,'quantity',1),unitPrice:integer(l.unit_price_kzt,'unit price'),total:integer(l.line_total_kzt,'line total')}));
  const sourceStatus=textValue(o.status,'order status'),state=archiveStatus[sourceStatus]||'unmapped';
  const completedDate=businessDate(o.completed_at??null),cancelledDate=businessDate(o.cancelled_at??null);
  // Refund is not an assumed cancellation. Preserve the original status.
  // Do not substitute pickup date for missing actual closure time.
  return {id:textValue(o.order_id,'order ID'),number:textValue(o.order_number,'order number'),customerId:textValue(o.customer_id,'customer ID'),customer:o.customer_name??null,sourceStatus,state,approvalStatus:o.approval_status??null,date:date(o.pickup_date,'pickup date'),time:o.pickup_time??null,productionDate:date(o.production_date,'production date'),method:o.delivery_type??null,total:integer(o.total_kzt,'order total'),items,closedDate:state==='done'?completedDate:state==='cancelled'?cancelledDate:null,completedDate,cancelledDate};
 });
 const orderIds=unique(orders,'id','order ID');
 const payments=list(s.payments,'payments').map(p=>{
  ensure(orderIds.has(p.order_id),'Unknown payment order');
  ensure(knownPaymentKinds.has(p.kind)&&knownPaymentStates.has(p.status),'Unknown payment type or status');
  const verifiedDate=businessDate(p.verified_at??null);
  ensure(p.status!=='verified'||verifiedDate!==null,'Verified payment missing date');
  return {id:textValue(p.payment_id,'payment ID'),orderId:p.order_id,kind:p.kind,state:p.status,amount:integer(p.amount_kzt,'payment amount',1),verifiedDate};
 });
 unique(payments,'id','payment ID');
 const inventory=list(s.inventory,'inventory').map(i=>({id:textValue(i.packaging_id,'packaging ID'),name:textValue(i.name,'packaging name'),stock:integer(i.stock_qty,'stock'),reserved:integer(i.reserved_qty,'reservation')}));
 unique(inventory,'id','packaging ID');
 const clients=new Map();
 for(const o of orders){if(!clients.has(o.customerId))clients.set(o.customerId,{id:o.customerId,name:o.customer,orders:[]});clients.get(o.customerId).orders.push(o.id);}
 return {environment:'test',readOnly:true,capacityModel:'legacy_units',catalog,orders,payments,inventory,clients:[...clients.values()],capabilities:{catalogRead:true,ordersRead:true,financeRead:true,inventoryRawRead:true,productionRead:false,availabilityRead:false,archiveDateFilter:false,chatRead:false,receiptRead:false,mutations:false}};
}
function financeMonth(model,month){
 ensure(/^\d{4}-(0[1-9]|1[0-2])$/.test(month),'Invalid month');
 const rows=model.payments.filter(p=>p.state==='verified'&&p.verifiedDate.startsWith(month+'-')).map(p=>({id:p.id,orderId:p.orderId,date:p.verifiedDate,amount:p.kind==='refund'?-p.amount:p.amount,kind:p.kind}));
 const incoming=rows.filter(r=>r.kind==='payment').reduce((a,r)=>a+r.amount,0),returned=-rows.filter(r=>r.kind==='refund').reduce((a,r)=>a+r.amount,0);
 return {rows,incoming,returned,net:incoming-returned,count:new Set(rows.filter(r=>r.kind==='payment').map(r=>r.orderId)).size};
}

export { projectSnapshot, financeMonth };
