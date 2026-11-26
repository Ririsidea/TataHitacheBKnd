import Order from './Order';
import OrderLineItem from './OrderLineItem';
import WebhookLog from './WebhookLog';
import InventorySnapshot from './InventorySnapshot';
import User from './User';
import DailyExport from './DailyExport';
import AdminDailyExport from './AdminDailyExport';

Order.hasMany(OrderLineItem, { as: 'lineItems', foreignKey: 'orderId', onDelete: 'CASCADE' });
OrderLineItem.belongsTo(Order, { foreignKey: 'orderId' });

export { Order, OrderLineItem, WebhookLog, InventorySnapshot, User, DailyExport, AdminDailyExport };
