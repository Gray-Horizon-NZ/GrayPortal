import { handleReadings } from "@/lib/vigil/source";

// Vigil source protocol v1, section 6. Signed requests only; the checking is in src/lib/vigil/source.ts.
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleReadings(request);
}
