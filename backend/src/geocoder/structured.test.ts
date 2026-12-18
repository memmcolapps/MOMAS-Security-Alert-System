import { describe, expect, test } from "bun:test";
import { extractState, geocode, geocodeStructured, locateReport } from "./index";

test("free text respects token boundaries, flexible separators and longest place first", () => {
  expect(extractState("Nigerian events in Akwa-Ibom")).toBe("Akwa Ibom");
  expect(geocode("JOS and port- HARCOURT")?.matched).toBe("port harcourt");
  expect(geocode("Nigerian residents")).toBeNull();
});

describe("structured locations", () => {
  test("an LGA named in the location is found, not just the state", () => {
    const found = geocodeStructured("Marte Local Government Area, Borno");
    expect(found?.state).toBe("Borno");
    expect(found?.matched).toBe("Marte");
  });

  test("a misspelt LGA is still found, within the named state", () => {
    // News copy wrote Karim-Lamdo; the gazetteer has Karim Lamido.
    const found = geocodeStructured("Binnari town, Karim-Lamdo LGA, Taraba State");
    expect(found?.state).toBe("Taraba");
    expect(found?.matched).toBe("Karim Lamido");
  });

  test("the most specific part that exists wins", () => {
    expect(geocodeStructured("Gidan Wawo village, Kakumi Ward, Bakori LGA, Katsina State")?.matched).toBe("Kakumi");
    expect(geocodeStructured("Chorbe market, Jos North LGA, Plateau State")?.level).toBe("lga");
  });

  test("a place in another state is never used", () => {
    // Yola exists in Plateau's gazetteer too; Adamawa's Yola is the one meant.
    expect(geocodeStructured("Yola North LGA, Adamawa")?.state).toBe("Adamawa");
  });

  test("exact and approximate names pick the highest population tier in the state", () => {
    const place = geocodeStructured("Isiokpo, Rivers");
    expect(place).toMatchObject({ matched: "Isiokpo", lat: 5.0024, lon: 6.8726 });
    expect(geocodeStructured("Isiozpo", "RIVERS")).toEqual(place);
  });

  test("equally close spellings keep nationwide name order", () => {
    // Bukuma appears first in Adamawa, but Buguma occurs earlier in Rivers.
    expect(geocodeStructured("Buzuma, Adamawa")).toMatchObject({ matched: "Buguma", state: "Adamawa" });
  });

  test("a location that only names the state has no coordinates, but still gives the state", () => {
    expect(geocodeStructured("Taraba state, Nigeria")).toBeNull();
    expect(locateReport({ locationText: "Taraba state, Nigeria", fullText: "At least 62 killed in Nigeria" }).state).toBe("Taraba");
  });

  test("article text naming another state does not override the location", () => {
    const { state } = locateReport({ locationText: "Marte Local Government Area, Borno", fullText: "Troops from Kaduna deployed" });
    expect(state).toBe("Borno");
  });
});
