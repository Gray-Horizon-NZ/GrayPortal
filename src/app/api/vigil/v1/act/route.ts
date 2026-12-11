import { handleAct } from "@/lib/vigil/source";

// Vigil source protocol v1.2, section 6d. Signed requests only; the checking is in src/lib/vigil/source.ts.
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleAct(request);
}
