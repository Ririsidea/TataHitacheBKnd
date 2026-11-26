import type { NextFunction, Request, Response } from 'express';
import { parseOrderListQuery, listOrders } from '../services/orderList.service';

// One employee's orders, newest first, one cursor page at a time. The list is always scoped to
// one employee by the required ?email= parameter - the query itself filters, never "fetch
// everything and filter in the frontend". Optional: status, fromDate, toDate, limit, after, before.
export async function getOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // JWT callers are always scoped to the authenticated employee. The API-key path remains
    // available for existing internal callers that explicitly provide an employee email.
    const query = req.user ? { ...req.query, email: req.user.email } : req.query;
    const parsed = parseOrderListQuery(query, { employeeRequired: true });
    if (parsed.error !== undefined) {
      res.status(400).json({ success: false, message: parsed.error });
      return;
    }
    const { data, pageInfo } = await listOrders(parsed.params);
    res.json({ success: true, data, pageInfo });
  } catch (err) {
    next(err);
  }
}
