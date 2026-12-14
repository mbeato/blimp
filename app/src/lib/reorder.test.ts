import { describe, expect, test } from "bun:test";
import { byOrder, dropIndex, moved, replaced, startReorder } from "./reorder";

describe("dropIndex", () => {
  // The other tabs' middles, left to right: the dragged tab goes before the first one right of the pointer.
  test("counts the middles left of the pointer", () => {
    expect(dropIndex([10, 30, 50], 0)).toBe(0);
    expect(dropIndex([10, 30, 50], 31)).toBe(2);
    expect(dropIndex([10, 30, 50], 99)).toBe(3);
  });
});

describe("moved", () => {
  test("takes the item out and puts it at its new place", () => {
    expect(moved(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moved(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moved(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });
});

describe("byOrder", () => {
  test("the dragged order first, then the rest as they came (a new tab at the end)", () => {
    const items = ["a", "b", "c", "new"];
    expect(byOrder(items, (x) => x, ["c", "a", "b"])).toEqual(["c", "a", "b", "new"]);
    expect(byOrder(items, (x) => x, ["gone", "b"])).toEqual(["b", "a", "c", "new"]);
    expect(byOrder(items, (x) => x, undefined)).toEqual(items);
  });
});

describe("replaced", () => {
  // A woken browser tab has a new id, at the old one's place in the dragged order.
  test("the new id where the old was; an order without the old one stays", () => {
    expect(replaced(["a", "b", "c"], "b", "x")).toEqual(["a", "x", "c"]);
    const order = ["a"];
    expect(replaced(order, "b", "x")).toBe(order);
    expect(replaced(undefined, "b", "x")).toBeUndefined();
  });
});

describe("startReorder", () => {
  test("supports vertical axis reordering with clientY and translateY", () => {
    const listeners = new Map<string, Set<EventListener>>();
    const prevAdd = globalThis.addEventListener;
    const prevRemove = globalThis.removeEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = ((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }) as typeof globalThis.removeEventListener;

    try {
      const mkEl = (top: number, height: number) => {
        const classes = new Set<string>();
        return {
          style: { transform: "" },
          classList: {
            add: (c: string) => classes.add(c),
            remove: (c: string) => classes.delete(c),
            has: (c: string) => classes.has(c),
          },
          getBoundingClientRect: () => ({ top, height, left: 0, width: 100 }),
        } as unknown as HTMLElement;
      };
      const items = [mkEl(0, 30), mkEl(30, 30), mkEl(60, 30)];
      const moves: [number, number][] = [];

      startReorder(
        { button: 0, clientX: 10, clientY: 15, pointerId: 1, currentTarget: items[0] },
        () => items,
        (from, to) => moves.push([from, to]),
        "y",
      );

      for (const fn of listeners.get("pointermove") ?? []) {
        fn({ pointerId: 1, clientX: 10, clientY: 50 } as PointerEvent);
      }
      expect(items[0].style.transform).toBe("translateY(35px)");
      expect((items[0].classList as unknown as { has: (c: string) => boolean }).has("tab-dragging")).toBe(true);

      for (const fn of listeners.get("pointerup") ?? []) {
        fn({ type: "pointerup", pointerId: 1, clientX: 10, clientY: 80 } as PointerEvent);
      }
      expect(items[0].style.transform).toBe("");
      expect(moves).toEqual([[0, 2]]);
    } finally {
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    }
  });
});
