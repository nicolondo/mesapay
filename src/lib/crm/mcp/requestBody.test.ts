import { expect, it } from "vitest";
import { oauthForm, requestText } from "./requestBody";

it("limits byte length with or without a declared length", async () => {
  const request = (headers?: HeadersInit) =>
    new Request("http://localhost", { method: "POST", body: "ññ", headers });
  expect(await requestText(request(), 4)).toBe("ññ");
  expect(await requestText(request(), 3)).toBeNull();
  expect(
    await requestText(request({ "content-length": "50000" }), 4),
  ).toBeNull();
});
it("requires form encoding and unique OAuth fields", async () => {
  const form = (body: string, type = "application/x-www-form-urlencoded") =>
    new Request("http://localhost", {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
  expect(await oauthForm(form("code=a&code=b"))).toBeNull();
  expect(await oauthForm(form("code=a", "text/plain"))).toBeNull();
  expect((await oauthForm(form("code=a")))?.get("code")).toBe("a");
});
