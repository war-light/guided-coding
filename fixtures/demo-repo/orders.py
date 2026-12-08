class Unauthorized(Exception):
    pass


class BadRequest(Exception):
    pass


ORDERS: list[dict] = []


def create_order(payload: dict | None, user: dict | None) -> dict:
    """Create an order for the current user.

    Contract: authenticated users only; payload needs `items` (non-empty list of
    {"sku": str, "qty": int}). Returns the stored order with its total quantity.
    Why: the checkout page calls this right after the cart is confirmed.
    """
    # TODO(human) 1: Reject anonymous users.
    #   How: compare `user` with None at the top and `raise Unauthorized()`.
    #   Why: orders belong to a user.
    # TODO(human) 2: Validate the items before touching storage.
    #   How: read `payload.get("items")`; if it is missing or empty, `raise BadRequest("items required")`.
    #   Why: fail fast with a 400-style error instead of a crash later.
    # TODO(human) 3: Build, store and return the order.
    #   How: a dict with `user_id`, `items` and `total_qty` (sum of each item's `qty`);
    #        `ORDERS.append(order)`, then return it.
    #   Why: checkout shows the stored order next.
    raise NotImplementedError
