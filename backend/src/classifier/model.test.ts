import { describe, expect, test } from "bun:test";
import { isDailyCap, parseTryAgainMs, resolveGroqModel } from ".";

describe("Groq model migration", () => {
  test("replaces the retired primary classifier", () => {
    expect(resolveGroqModel("llama-3.1-8b-instant", "fallback"))
      .toBe("openai/gpt-oss-20b");
  });

  test("replaces the retired verifier", () => {
    expect(resolveGroqModel("llama-3.3-70b-versatile", "fallback"))
      .toBe("openai/gpt-oss-120b");
  });

  test("preserves supported custom models", () => {
    expect(resolveGroqModel("qwen/qwen3.6-27b", "fallback"))
      .toBe("qwen/qwen3.6-27b");
  });
});

describe("Groq daily token cap", () => {
  const tpd = "Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 198368, Requested 2816. Please try again in 8m31.488s.";
  const tpm = "Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2816. Please try again in 12.5s.";

  test("tells a per-day cap from a per-minute one", () => {
    expect(isDailyCap(tpd)).toBe(true);
    expect(isDailyCap(tpm)).toBe(false);
  });

  test("reads Groq's wait time", () => {
    expect(parseTryAgainMs(tpd)).toBe(511_488);
    expect(parseTryAgainMs(tpm)).toBe(12_500);
    expect(parseTryAgainMs("Please try again in 1h2m3s.")).toBe(3_723_000);
    expect(parseTryAgainMs("no wait given")).toBeNull();
  });
});
