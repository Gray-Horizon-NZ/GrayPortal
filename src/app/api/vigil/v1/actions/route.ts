import { handleActions } from "@/lib/vigil/source";

// Vigil source protocol v1.2, section 6c. Signed requests only; the checking is in src/lib/vigil/source.ts.
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleActions(request);
}
