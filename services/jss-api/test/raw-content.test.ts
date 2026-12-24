import { expect, it } from "vitest";

import publicApp from "../src/public";
import type { PublicEnv } from "../src/shared/types";
import { stubD1 } from "./helpers";

it("pCloud 保管の原本は R2 を読まず、archived と答える", async () => {
  let reads = 0;
  const env: PublicEnv = {
    DB: stubD1(() => [{
      r2_bucket: "pcloud:/kabulab-archive", r2_key: "raw/edinet/csv/a.zip", license_tag: "commercial-ok",
    }]),
    RAW: { async get() { reads++; return null; } } as unknown as R2Bucket,
    SURFACE: "public",
  };
  const response = await publicApp.request(`/v1/files/${"a".repeat(64)}/content`, {}, env);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: "archived" } });
  expect(reads).toBe(0);
});
