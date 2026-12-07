import { describe, expect, it } from "vitest";
import { matchCupsQueue } from "./cupsQueues";

const queues = ["Brother_QL_810W", "Brother_QL_810W_Resell_lausanne_ch_48GB_RAM_RICH", "Inateck_PR40"];

describe("matchCupsQueue", () => {
  it("keeps an exact name", () => expect(matchCupsQueue("Inateck_PR40", queues)).toBe("Inateck_PR40"));
  it("maps the name as people write it", () => {
    expect(matchCupsQueue("Inateck PR40", queues)).toBe("Inateck_PR40");
    expect(matchCupsQueue("inateck-pr40", queues)).toBe("Inateck_PR40");
  });
  it("does not guess between lookalikes or unknown names", () => {
    expect(matchCupsQueue("Brother QL 810", queues)).toBeNull();
    expect(matchCupsQueue("Zebra", queues)).toBeNull();
    expect(matchCupsQueue("Brother_QL_810W", queues)).toBe("Brother_QL_810W");
  });
});
