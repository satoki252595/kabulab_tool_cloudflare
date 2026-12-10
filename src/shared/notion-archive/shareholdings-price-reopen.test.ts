import { describe, expect, it } from "vitest";
import { classifyPriceReadback, type PriceReadbackRow } from "./shareholdings.js";

const pricedRow: PriceReadbackRow = { originalVerified: true, priceVerified: true, price: 2600, value: 434_200_000 };
const unpricedRow: PriceReadbackRow = { originalVerified: true, priceVerified: false, price: null, value: null };

describe("classifyPriceReadback", () => {
  it("照合済と未価格が混在しても件数を数える", () => {
    expect(classifyPriceReadback([pricedRow, unpricedRow, pricedRow], 3)).toEqual({ priced: 2, unpriced: 1 });
  });

  it("行数が原表と一致しなければ止める", () => {
    expect(() => classifyPriceReadback([pricedRow], 2)).toThrow(/行数/);
  });

  it("原本未照合の行があれば止める", () => {
    expect(() => classifyPriceReadback([{ ...pricedRow, originalVerified: false }], 1)).toThrow(/原本未照合/);
  });

  it("照合済なのに株価が無ければ止める", () => {
    expect(() => classifyPriceReadback([{ ...pricedRow, price: null }], 1)).toThrow(/株価/);
  });

  it("未照合なのに株価だけ書かれていれば止める", () => {
    expect(() => classifyPriceReadback([{ ...unpricedRow, price: 100 }], 1)).toThrow(/株価だけ/);
  });

  it("未照合なのに保有時価だけ書かれていれば止める", () => {
    expect(() => classifyPriceReadback([{ ...unpricedRow, value: 100 }], 1)).toThrow(/保有時価だけ/);
  });
});
