import { expect, test } from "bun:test";
import { extractEntitiesFromText } from "./entities";

test("reused patterns preserve word boundaries, overlapping roles and extraction order", () => {
  const text = "Nigerian Army and NSCDC in Lagos. Lagos police command and POLICE.";
  const expected = [
    ["location", "Lagos"], ["actor", "police"], ["actor", "Nigerian Army"],
    ["actor", "NSCDC"], ["organization", "Nigerian Army"], ["organization", "Police Command"], ["organization", "NSCDC"],
  ];
  for (let i = 0; i < 2; i++) {
    expect(extractEntitiesFromText(text).map((e) => [e.entity_type, e.value])).toEqual(expected);
    expect(extractEntitiesFromText("Nigerian policemen")).toEqual([]);
  }
});
