/**
 * Investments Data
 */

// Remember to update this date whenever the investment data or the Investments page design changes
export const updatedAt = "2025-05-02";

import type { Investment } from "../src/types/investment";
import { investmentsA } from "./investments/ids-a.ts";
import { investmentsB } from "./investments/ids-b.ts";
import { investmentsC } from "./investments/ids-c.ts";
import { investmentsDToF } from "./investments/ids-d-f.ts";
import { investmentsGToI } from "./investments/ids-g-i.ts";
import { investmentsJToL } from "./investments/ids-j-l.ts";
import { investmentsMToO } from "./investments/ids-m-o.ts";
import { investmentsP } from "./investments/ids-p.ts";
import { investmentsR } from "./investments/ids-r.ts";
import { investmentsS } from "./investments/ids-s.ts";
import { investmentsT } from "./investments/ids-t.ts";
import { investmentsUToZ } from "./investments/ids-u-z.ts";

export const investments: Investment[] = [
  ...investmentsA,
  ...investmentsB,
  ...investmentsC,
  ...investmentsDToF,
  ...investmentsGToI,
  ...investmentsJToL,
  ...investmentsMToO,
  ...investmentsP,
  ...investmentsR,
  ...investmentsS,
  ...investmentsT,
  ...investmentsUToZ,
];
