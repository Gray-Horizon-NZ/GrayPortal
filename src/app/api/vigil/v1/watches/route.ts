import { handleWatches } from "@/lib/vigil/source";

// Vigil source protocol v1, section 5. Signed requests only; the checking is in src/lib/vigil/source.ts.
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleWatches(request);
}
