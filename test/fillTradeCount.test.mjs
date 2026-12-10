import test from "node:test";
import assert from "node:assert/strict";
import { todayOpeningTradeKeys } from "../agents/accountReconcile.mjs";

const start = Date.UTC(2026, 11, 10);

test("uses MFP fill time in epoch milliseconds and groups partial fills by order", () => {
  const keys = todayOpeningTradeKeys([
    { id: "fill-1", order_id: "order-1", time: start + 1000, reduce_only: false },
    { id: "fill-2", order_id: "order-1", time: start + 2000, reduce_only: false },
    { id: "fill-3", order_id: "order-2", time: start + 3000, reduce_only: false },
  ], start);
  assert.deepEqual(keys, ["order:order-1", "order:order-1", "order:order-2"]);
  assert.equal(new Set(keys).size, 2);
});

test("falls back to unique fill IDs conservatively when order IDs are omitted", () => {
  const keys = todayOpeningTradeKeys([
    { id: "fill-a", time: start + 1000, reduce_only: false },
    { id: "fill-b", time: start + 2000, reduce_only: false },
  ], start);
  assert.deepEqual(keys, ["fill:fill-a", "fill:fill-b"]);
});

test("supports legacy settled_at seconds and excludes prior-day and reduce-only fills", () => {
  const keys = todayOpeningTradeKeys([
    { id: "old", order_id: "old-order", settled_at: (start - 1000) / 1000, reduce_only: false },
    { id: "close", order_id: "close-order", time: start + 1000, reduce_only: true },
    { id: "today", order_id: "today-order", settled_at: (start + 2000) / 1000, reduce_only: false },
  ], start);
  assert.deepEqual(keys, ["order:today-order"]);
});

test("fails closed when a fill has no timestamp or any stable identifier", () => {
  assert.throws(() => todayOpeningTradeKeys([{ id: "x", order_id: "o" }], start), /omitted time/);
  assert.throws(() => todayOpeningTradeKeys([{ time: start + 1 }], start), /omitted its unique fill id/);
});
