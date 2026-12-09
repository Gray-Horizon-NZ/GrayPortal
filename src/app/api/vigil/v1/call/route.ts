import { handleCall } from "@/lib/vigil/source";

// Vigil source protocol v1, section 6b. Signed requests only; the checking is in src/lib/vigil/source.ts.
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export function POST(request: Request) {
  return handleCall(request);
}
