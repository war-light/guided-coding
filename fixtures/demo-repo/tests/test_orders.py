import pytest

from orders import BadRequest, Unauthorized, create_order

USER = {"id": 1}


def test_creates_order():
    order = create_order({"items": [{"sku": "a", "qty": 2}]}, USER)
    assert order["user_id"] == 1
    assert order["total_qty"] == 2


def test_rejects_anonymous():
    with pytest.raises(Unauthorized):
        create_order({"items": [{"sku": "a", "qty": 1}]}, None)


def test_rejects_missing_items():
    with pytest.raises(BadRequest):
        create_order({}, USER)


@pytest.mark.skip(reason="guide:polish p1")
def test_rejects_non_positive_qty():
    with pytest.raises(BadRequest):
        create_order({"items": [{"sku": "a", "qty": 0}]}, USER)
