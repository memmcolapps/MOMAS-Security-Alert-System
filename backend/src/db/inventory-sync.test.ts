import { describe, expect, test } from "bun:test";
import { decideRadios } from "./inventory-sync";

// A radio whose IMEI another device row already holds used to abort the whole
// sync on the unique index, so no radio updated at all. It must now be synced
// without the IMEI and reported, and everything else must carry on.
function decide(rows: any[], radios: any[]) {
  const rowsById = new Map<string, any>(rows.map((row) => [row.device_id, { ...row }]));
  const decided = decideRadios({
    inventory: { radios },
    rowsById,
    membershipsByRadio: new Map(),
    groupById: new Map(),
    unitByGroup: new Map(),
    organizationByCompany: new Map(),
    dispatcherUid: "D1",
    presenceKnown: true,
  });
  return { ...decided, rowsById };
}

const handAdded = { device_id: "900", imei: "IMEI-1", pocstars_managed: false };

describe("decideRadios IMEI clashes", () => {
  test("a new radio reporting a hand-added device's IMEI is created without it", () => {
    const { rowsById, imeiConflicts, radiosCreated, seenRadioIds } = decide(
      [handAdded],
      [{ id: "200", imei: "IMEI-1" }, { id: "201", imei: "IMEI-2" }],
    );
    expect(radiosCreated).toBe(2);
    expect(seenRadioIds).toEqual(["200", "201"]);
    expect(rowsById.get("200").imei).toBeNull();
    expect(rowsById.get("201").imei).toBe("IMEI-2");
    expect(rowsById.get("900").imei).toBe("IMEI-1");
    expect(imeiConflicts).toEqual([{ radioId: "200", imei: "IMEI-1", heldBy: "900" }]);
  });

  test("an existing radio keeps its own IMEI when the reported one is taken", () => {
    const { rowsById, imeiConflicts, seenRadioIds } = decide(
      [handAdded, { device_id: "201", imei: "IMEI-OWN", pocstars_managed: true }],
      [{ id: "201", imei: "IMEI-1" }],
    );
    // Still seen, so it is not marked missing.
    expect(seenRadioIds).toEqual(["201"]);
    expect(rowsById.get("201").imei).toBe("IMEI-OWN");
    expect(imeiConflicts).toEqual([{ radioId: "201", imei: "IMEI-1", heldBy: "900" }]);
  });

  test("two known radios reporting the same IMEI: the first keeps it", () => {
    const { rowsById, imeiConflicts } = decide(
      [{ device_id: "300", imei: null, pocstars_managed: true }, { device_id: "301", imei: null, pocstars_managed: true }],
      [{ id: "300", imei: "IMEI-9" }, { id: "301", imei: "IMEI-9" }],
    );
    expect(rowsById.get("300").imei).toBe("IMEI-9");
    expect(rowsById.get("301").imei).toBeNull();
    expect(imeiConflicts).toEqual([{ radioId: "301", imei: "IMEI-9", heldBy: "300" }]);
  });

  test("a re-flashed radio still takes over its managed predecessor's IMEI", () => {
    const { rowsById, imeiConflicts, radiosSuperseded } = decide(
      [{ device_id: "101", imei: "IMEI-5", pocstars_managed: true, organization_id: 4 }],
      [{ id: "201", imei: "IMEI-5" }],
    );
    expect(radiosSuperseded).toBe(1);
    expect(rowsById.get("101").imei).toBeNull();
    expect(rowsById.get("201").imei).toBe("IMEI-5");
    expect(rowsById.get("201").organization_id).toBe(4);
    expect(imeiConflicts).toEqual([]);
  });

  test("a radio that changes IMEI frees the old one for a later radio", () => {
    const { rowsById, imeiConflicts } = decide(
      [{ device_id: "400", imei: "IMEI-A", pocstars_managed: true }],
      [{ id: "400", imei: "IMEI-B" }, { id: "401", imei: "IMEI-A" }],
    );
    expect(rowsById.get("400").imei).toBe("IMEI-B");
    expect(rowsById.get("401").imei).toBe("IMEI-A");
    expect(imeiConflicts).toEqual([]);
  });
});
