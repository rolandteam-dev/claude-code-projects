import { NextRequest } from "next/server";

import { proxyIngest } from "@/lib/ingestProxy";

export async function POST(request: NextRequest) {
  return proxyIngest(request, "/api/categorize/rerun");
}
