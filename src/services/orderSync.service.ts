import { sequelize } from '../config/db';
import { Order, OrderLineItem } from '../models';
import type { OrderInstance, OrderAttributes, OrderCreationAttributes } from '../models/Order';
import { UniqueConstraintError } from 'sequelize';
import { shopifyOrderStatusLabel, shopifyDeliveryStatus, shopifyTracking } from '../utils/orderStatus';
import type { ShopifyFulfillment, ShopifyOrder } from '../types/shopify';
import { shopify } from '../config/env';

type OrderFields = Partial<
  Pick<
    OrderAttributes,
    | 'status'
    | 'financialStatus'
    | 'fulfillmentStatus'
    | 'closedAt'
    | 'totalPrice'
    | 'deliveryStatus'
    | 'trackingNumber'
    | 'trackingUrl'
    | 'carrier'
    | 'orderNumber'
    | 'subtotalPrice'
    | 'totalDiscount'
    | 'totalTax'
    | 'shippingCharge'
    | 'paymentMethod'
    | 'orderNote'
    | 'tags'
    | 'cancelReason'
    | 'cancelledAt'
    | 'shippedAt'
    | 'deliveredAt'
  >
>;

export interface ShopifyEmployeeFields {
  name: string | null;
  email: string;
  phone: string | null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function noteAttribute(shopifyOrder: ShopifyOrder, wantedName: string): string | null {
  const attribute = (shopifyOrder.note_attributes || []).find(
    (item) => String(item.name || '').trim().toLowerCase() === wantedName.toLowerCase()
  );
  const value = typeof attribute?.value === 'string' ? attribute.value.trim() : '';
  return value || null;
}

function firstNoteAttribute(shopifyOrder: ShopifyOrder, names: string[]): string | null {
  for (const name of names) {
    const value = noteAttribute(shopifyOrder, name);
    if (value) return value;
  }
  return null;
}

function hasEmployeeIdentifiers(shopifyOrder: ShopifyOrder): boolean {
  return Boolean(noteAttribute(shopifyOrder, 'employeeId') || noteAttribute(shopifyOrder, 'ticketId'));
}

function hasLegacyEmployeeAttributes(shopifyOrder: ShopifyOrder): boolean {
  return Boolean(noteAttribute(shopifyOrder, 'email') && hasEmployeeIdentifiers(shopifyOrder));
}

// MAP employee identity is deliberately read only from note_attributes. Shopify's order/customer
// email identifies the customer or checkout contact, not the employee who owns the MAP order.
export function employeeFieldsFromShopifyOrder(shopifyOrder: ShopifyOrder): ShopifyEmployeeFields | null {
  const noteEmail = firstNoteAttribute(shopifyOrder, ['employeeEmail', ...(hasLegacyEmployeeAttributes(shopifyOrder) ? ['email'] : [])]);
  // A live Shopify email is normally the customer's contact. Only use it as a fallback when the
  // same order also carries employeeId/ticketId metadata, which is the legacy MAP shape.
  const markedOrderEmail = hasEmployeeIdentifiers(shopifyOrder) && isMapShopifyOrder(shopifyOrder)
    ? (shopifyOrder.email || shopifyOrder.contact_email)
    : null;
  const email = (noteEmail || markedOrderEmail || '').trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) return null;
  return {
    name: firstNoteAttribute(shopifyOrder, ['employeeName', ...(hasLegacyEmployeeAttributes(shopifyOrder) ? ['name'] : [])]),
    email,
    phone: firstNoteAttribute(shopifyOrder, ['employeePhone', ...(hasLegacyEmployeeAttributes(shopifyOrder) ? ['phone'] : [])]),
  };
}

function hasMapTag(shopifyOrder: ShopifyOrder): boolean {
  return String(shopifyOrder.tags || '')
    .split(',')
    .some((tag) => tag.trim().toLowerCase() === 'map');
}

// Shopify's REST order payload identifies Online Store as source_name="web". The custom MAP
// channel currently arrives as source_name/app_id="426428137473"; the configured app id keeps
// this portable if Shopify assigns a different id in another store. Some Shopify responses can
// expose the registered channel name directly, so that exact name is accepted too.
export function classifyShopifyOrderChannel(shopifyOrder: ShopifyOrder): 'STORE' | 'MAP' | null {
  const sourceName = String(shopifyOrder.source_name || '').trim();
  const appId = String(shopifyOrder.app_id || '').trim();
  const mapSource = sourceName === shopify.mapChannelName || sourceName === shopify.mapAppId || appId === shopify.mapAppId;
  const onlineStoreSource = sourceName.toLowerCase() === 'web' || sourceName.toLowerCase() === 'online store';

  if (mapSource && hasMapTag(shopifyOrder)) return 'MAP';
  if (onlineStoreSource && !hasMapTag(shopifyOrder)) return 'STORE';
  return null;
}

export function isMapShopifyOrder(shopifyOrder: ShopifyOrder): boolean {
  return classifyShopifyOrderChannel(shopifyOrder) === 'MAP';
}

function validShopifyDate(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function toMoney(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// Sums one money field across a list (discount allocations' `amount`, tax/shipping lines'
// `price`) into one number, or undefined if none of the items had a value.
function sumMoney<T>(items: T[] | undefined, extract: (item: T) => string | number | null | undefined): number | undefined {
  if (!items || !items.length) return undefined;
  let total = 0;
  let any = false;
  for (const item of items) {
    const n = toMoney(extract(item));
    if (n !== undefined) {
      total += n;
      any = true;
    }
  }
  return any ? Math.round(total * 100) / 100 : undefined;
}

// shippedAt: the earliest non-cancelled fulfillment's created_at. deliveredAt: the updated_at of
// the fulfillment whose shipment_status is "delivered". Neither is PII - safe from any source
// (REST or webhook) - unlike the address/customer fields in services/orderDetails.ts.
function shippedDeliveredFields(fulfillments: ShopifyFulfillment[] | undefined): Record<string, unknown> {
  const active = (fulfillments || []).filter((f) => String(f.status || '').toLowerCase() !== 'cancelled');
  if (!active.length) return {};
  const createdDates = active.map((f) => f.created_at).filter((d): d is string => Boolean(d)).sort();
  const delivered = active.find((f) => String(f.shipment_status || '').toLowerCase() === 'delivered');
  const fields: Record<string, unknown> = {
    shippedAt: createdDates[0] ? new Date(createdDates[0]) : undefined,
    deliveredAt: delivered?.updated_at ? new Date(delivered.updated_at) : undefined,
  };
  Object.keys(fields).forEach((key) => fields[key] === undefined && delete fields[key]);
  return fields;
}

// The order columns Shopify owns, read from a Shopify order (REST shape - the same field names
// the webhooks use): status, payment, fulfilment, delivery, tracking, total, and (added for the
// export sheet) order number, totals, payment method, note/tags, cancel reason and ship/deliver
// dates. Every field here is confirmed NOT redacted on a live REST read (unlike
// services/orderDetails.ts's address/customer fields, which are) - safe to call from
// admin actions and the fulfillment-webhook mirror, neither of which has the raw webhook
// body. A field the payload does not carry is left out, so a partial payload never
// blanks what MAP already has.
export function orderFieldsFromShopify(shopifyOrder: ShopifyOrder): OrderFields {
  const total = shopifyOrder.current_total_price ?? shopifyOrder.total_price;
  const fields: Record<string, unknown> = {
    status: shopifyOrderStatusLabel(shopifyOrder).toLowerCase(),
    financialStatus: shopifyOrder.financial_status,
    fulfillmentStatus: shopifyOrder.fulfillment_status,
    closedAt: shopifyOrder.closed_at || null,
    totalPrice: total !== undefined && total !== null ? Number(total) : undefined,
    orderNumber: shopifyOrder.name ?? undefined,
    subtotalPrice: toMoney(shopifyOrder.subtotal_price),
    totalDiscount: toMoney(shopifyOrder.total_discounts),
    totalTax: toMoney(shopifyOrder.total_tax),
    shippingCharge: sumMoney(shopifyOrder.shipping_lines, (l) => l.price),
    paymentMethod: shopifyOrder.payment_gateway_names?.length ? shopifyOrder.payment_gateway_names.join(', ') : undefined,
    orderNote: shopifyOrder.note ?? undefined,
    tags: shopifyOrder.tags ?? undefined,
    ...(classifyShopifyOrderChannel(shopifyOrder) ? { channel: classifyShopifyOrderChannel(shopifyOrder) } : {}),
    cancelReason: shopifyOrder.cancel_reason ?? undefined,
    cancelledAt: shopifyOrder.cancelled_at ? new Date(shopifyOrder.cancelled_at) : undefined,
    ...(Array.isArray(shopifyOrder.fulfillments)
      ? { deliveryStatus: shopifyDeliveryStatus(shopifyOrder), ...shopifyTracking(shopifyOrder), ...shippedDeliveredFields(shopifyOrder.fulfillments) }
      : {}),
  };
  Object.keys(fields).forEach((key) => fields[key] === undefined && delete fields[key]);
  return fields as OrderFields;
}

interface MirroredLine {
  sku: string | null | undefined;
  title: string | null | undefined;
  quantity: number;
  price: number | undefined;
  variantTitle: string | null | undefined;
  lineDiscount: number | undefined;
  lineTax: number | undefined;
}

// After an order is edited in Shopify Admin, removed/reduced units are excluded: quantity is
// current_quantity when Shopify sends it, and lines that ended at 0 are dropped. variantTitle/
// lineDiscount/lineTax are not PII - safe from either a webhook payload or a live REST read.
export function lineItemsFromShopify(shopifyOrder: ShopifyOrder): MirroredLine[] {
  return (shopifyOrder.line_items || [])
    .map((li) => ({
      sku: li.sku,
      title: li.title,
      quantity: (Number.isInteger(li.current_quantity) ? li.current_quantity : li.quantity) as number,
      price: li.price ? Number(li.price) : undefined,
      variantTitle: li.variant_title ?? undefined,
      lineDiscount: sumMoney(li.discount_allocations, (d) => d.amount),
      lineTax: sumMoney(li.tax_lines, (t) => t.price),
    }))
    .filter((li) => li.quantity > 0);
}

// Mirrors a full Shopify order into MySQL: orders + order_line_items, inside one transaction
// with a row lock. Idempotent: syncing the same order twice (for example, repeated webhook
// delivery) ends in the same state and can never duplicate line items.
// REST-sourced only - see orderFieldsFromShopify's comment on why this never touches PII fields.
export async function syncLocalOrderFromShopify(shopifyOrder: ShopifyOrder): Promise<number | null> {
  const shopifyOrderId = String(shopifyOrder.id);

  return sequelize.transaction(async (transaction) => {
    const order = await Order.findOne({ where: { shopifyOrderId }, transaction, lock: transaction.LOCK.UPDATE });
    // Not an order MAP knows about - nothing to mirror.
    if (!order) return null;

    await order.update(orderFieldsFromShopify(shopifyOrder), { transaction });

    const lineItems = lineItemsFromShopify(shopifyOrder).map((li) => ({ ...li, orderId: order.id }));
    await OrderLineItem.destroy({ where: { orderId: order.id }, transaction });
    if (lineItems.length) {
      await OrderLineItem.bulkCreate(lineItems, { transaction });
    }
    return order.id;
  });
}

// Upserts an order straight from a webhook payload: creates the row if MAP has never seen this
// shopify_order_id before, or updates it if it has - then always replaces its line items and
// (raw SQL, not a model attribute - see models/Order.ts) the backend-only raw_payload column.
// `extraFields` is where the caller merges in anything read ONLY from the raw webhook body
// (services/orderDetails.ts's address/customer fields) - this function itself stays REST-safe,
// built on the same orderFieldsFromShopify/lineItemsFromShopify every other caller uses.
export async function upsertOrderFromWebhook(
  shopifyOrder: ShopifyOrder,
  extraFields: Record<string, unknown> = {}
): Promise<{ orderId: number; created: boolean }> {
  const shopifyOrderId = String(shopifyOrder.id);
  // Webhook-created rows can arrive before the MAP create-order request, so employee identity
  // must be recovered from the Shopify note attributes here as well. Never fall back to the
  // Shopify customer/order email: that is a checkout contact, not the employee owner.
  const employee = employeeFieldsFromShopifyOrder(shopifyOrder);
  const employeeOrderFields = employee && isMapShopifyOrder(shopifyOrder) ? employee : {};
  const fields = { ...orderFieldsFromShopify(shopifyOrder), ...employeeOrderFields, ...extraFields };
  const lineItems = lineItemsFromShopify(shopifyOrder);

  return sequelize.transaction(async (transaction) => {
    const existing = await Order.findOne({ where: { shopifyOrderId }, transaction, lock: transaction.LOCK.UPDATE });
    let orderId: number;
    let created = false;

    if (existing) {
      await existing.update(fields as Partial<OrderAttributes>, { transaction });
      orderId = existing.id;
    } else {
      const row = await Order.create({ shopifyOrderId, ...fields } as OrderCreationAttributes, { transaction });
      orderId = row.id;
      created = true;
    }

    await OrderLineItem.destroy({ where: { orderId }, transaction });
    const rows = lineItems.map((li) => ({ ...li, orderId }));
    if (rows.length) await OrderLineItem.bulkCreate(rows, { transaction });

    await sequelize.query('UPDATE orders SET raw_payload = ? WHERE id = ?', {
      replacements: [JSON.stringify(shopifyOrder), orderId],
      transaction,
    });

    return { orderId, created };
  });
}

export type MapOrderImportResult =
  | { outcome: 'inserted'; orderId: number }
  | { outcome: 'duplicate'; orderId: number }
  | { outcome: 'repaired'; orderId: number }
  | { outcome: 'not_map' }
  | { outcome: 'missing_employee' };

function isShopifyOrderIdConflict(err: unknown): boolean {
  if (!(err instanceof UniqueConstraintError)) return false;
  if (err.fields && ('shopify_order_id' in err.fields || 'shopifyOrderId' in err.fields)) return true;
  return err.errors?.some((item) => item.path === 'shopify_order_id' || item.path === 'shopifyOrderId') ?? false;
}

// Imports only a missing, reliably identified MAP order. Existing rows are intentionally left
// untouched: webhook flows remain responsible for updating them, and a historical
// recovery must never overwrite a local employee association or a locally captured detail field.
// The unique shopify_order_id constraint plus the duplicate retry path makes concurrent/rerun
// backfills idempotent.
export async function importMapOrderIfMissing(shopifyOrder: ShopifyOrder): Promise<MapOrderImportResult> {
  if (!isMapShopifyOrder(shopifyOrder)) return { outcome: 'not_map' };
  const employee = employeeFieldsFromShopifyOrder(shopifyOrder);
  if (!employee) return { outcome: 'missing_employee' };

  const shopifyOrderId = String(shopifyOrder.id);
  const fields = {
    ...orderFieldsFromShopify(shopifyOrder),
    ...employee,
    channel: 'MAP',
    ...(validShopifyDate(shopifyOrder.created_at) ? { createdAt: validShopifyDate(shopifyOrder.created_at) } : {}),
    ...(validShopifyDate(shopifyOrder.updated_at) ? { updatedAt: validShopifyDate(shopifyOrder.updated_at) } : {}),
  };
  const lineItems = lineItemsFromShopify(shopifyOrder);

  try {
    return await sequelize.transaction(async (transaction) => {
      const existing = await Order.findOne({ where: { shopifyOrderId }, transaction, lock: transaction.LOCK.UPDATE });
      if (existing) {
        // A webhook may already have created the order row before employee metadata was
        // available to the local insert. Repair only missing identity fields; do not overwrite
        // an existing employee association or any status/detail fields.
        const updates: Record<string, unknown> = {};
        const existingEmail = typeof existing.email === 'string' ? existing.email.trim().toLowerCase() : '';
        if (!existingEmail) {
          updates.name = employee.name;
          updates.email = employee.email;
          updates.phone = employee.phone;
        } else if (existingEmail === employee.email) {
          if (!existing.name && employee.name) updates.name = employee.name;
          if (!existing.phone && employee.phone) updates.phone = employee.phone;
        }
        if (existingEmail === '' || existingEmail === employee.email) {
          if (!existing.channel) updates.channel = 'MAP';
        }
        if (Object.keys(updates).length) {
          await existing.update(updates, { transaction });
          return { outcome: 'repaired', orderId: existing.id };
        }
        return { outcome: 'duplicate', orderId: existing.id };
      }

      const row = await Order.create({ shopifyOrderId, ...fields } as OrderCreationAttributes, { transaction });
      const rows = lineItems.map((li) => ({ ...li, orderId: row.id }));
      if (rows.length) await OrderLineItem.bulkCreate(rows, { transaction });
      return { outcome: 'inserted', orderId: row.id };
    });
  } catch (err) {
    // A concurrent backfill can pass the SELECT before the other transaction commits. The DB's
    // unique index is the final guard; treat that race as the same idempotent duplicate result.
    if (!isShopifyOrderIdConflict(err)) throw err;
    const existing = await Order.findOne({ where: { shopifyOrderId } });
    if (existing) return { outcome: 'duplicate', orderId: existing.id };
    throw err;
  }
}

