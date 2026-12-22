// True when the reviewer has a delivered or completed order containing the
// product. Computed on read, so it stays correct as order statuses change.
// Shared by the product routes and the catalogue snapshot so both say the same thing.
export const VERIFIED_PURCHASE_SQL = `EXISTS (
    SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = r.user_id AND oi.product_id = r.product_id
       AND o.status IN ('delivered', 'completed'))`;
