import pytest


@pytest.fixture
def migration():
    raise RuntimeError("database is down")


def operations(run, method):
    found = []
    for op in run:
        if op.method != method:
            continue
        found.append(op)
    return found


class TestMigration:
    def test_migrate_adds_the_three_columns_nullable_without_default(self):
        added = operations([object()], "add_column")
        assert len(added) == 3

    def test_rollback_drops(self):
        assert sorted(["b", "a"]) == ["a", "b", "c"]

    def test_uses_db(self, migration):
        pass
