import { describe, expect, it } from "vitest";
import { wellFormedJsonStringify, wellFormedJsonText, wellFormedText, wellFormedValue, withWellFormedJsonBody } from "./well-formed-text";

describe("well-formed-text", () => {
  it("replaces only unpaired surrogates", () => {
    expect(wellFormedText("🚀 ok")).toBe("🚀 ok");
    expect(wellFormedText("cut \ud83d")).toBe("cut \uFFFD");
    expect(wellFormedValue({ a: ["x\ude80"], n: 1 })).toEqual({ a: ["x\uFFFD"], n: 1 });
  });

  it("stringifies without an escaped unpaired surrogate", () => {
    expect(wellFormedJsonStringify({ content: "cut \ud83d" })).toBe('{"content":"cut \uFFFD"}');
    expect(wellFormedJsonStringify({ content: "cut \udc00" })).toBe('{"content":"cut \uFFFD"}');
    expect(wellFormedJsonStringify({ content: "🚀" })).toBe('{"content":"🚀"}');
  });

  it("makes a JSON body well-formed and passes non-JSON through untouched", async () => {
    const sent: Array<{ body?: string }> = [];
    const fakeFetch = (async (_input: unknown, init?: RequestInit) => {
      sent.push({ body: typeof init?.body === "string" ? init.body : undefined });
      return new Response("ok");
    }) as typeof fetch;
    const wrapped = withWellFormedJsonBody(fakeFetch);
    await wrapped("https://example.test/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "half \ud83d" }] }) });
    await wrapped("https://example.test/v1/upload", { method: "POST", body: "not json \ud83d" });
    expect(JSON.parse(sent[0].body!)).toEqual({ messages: [{ role: "user", content: "half \uFFFD" }] });
    expect(sent[1].body).toBe("not json \ud83d");
    expect(wellFormedJsonText(JSON.stringify({ a: "ok" }))).toBe(JSON.stringify({ a: "ok" }));
  });
});
