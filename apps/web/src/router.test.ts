import { describe, expect, it } from "vitest";
import { parseRoute } from "./router";

describe("routes", () => {
  it("parses every page", () => {
    expect(parseRoute("/", "")).toEqual({ page: "home" });
    expect(parseRoute("/boards", "")).toEqual({ page: "boards" });
    expect(parseRoute("/b/abc_1", "?template=kanban")).toEqual({ page: "board", docId: "abc_1", template: "kanban", viewMode: false });
    expect(parseRoute("/b/abc", "?mode=view&token=t")).toEqual({ page: "board", docId: "abc", viewMode: true, token: "t" });
  });

  it("keeps old ?doc= links working and rejects bad ids", () => {
    expect(parseRoute("/", "?doc=team")).toMatchObject({ page: "board", docId: "team" });
    expect(parseRoute("/b/bad%20id", "")).toEqual({ page: "home" });
    expect(parseRoute("/nope", "")).toEqual({ page: "home" });
  });
});

describe("sign-up and sign-in pages", () => {
  it("routes /signup and /login, keeping only same-site return paths", () => {
    expect(parseRoute("/signup", "")).toEqual({ page: "auth", mode: "signUp" });
    expect(parseRoute("/login", "?next=%2Fb%2Fabc")).toEqual({ page: "auth", mode: "signIn", next: "/b/abc" });
    expect(parseRoute("/signin", "")).toEqual({ page: "auth", mode: "signIn" });
    for (const evil of ["https://evil.example", "//evil.example", String.raw`/\evil.example`, "javascript:alert(1)"]) {
      expect(parseRoute("/login", `?next=${encodeURIComponent(evil)}`)).toEqual({ page: "auth", mode: "signIn" });
    }
  });
});
