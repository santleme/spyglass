import { searchIndex } from "@/lib/docs";

// Read by the search box in the docs. Built at build time from the same files as the pages.
export function GET() {
  return Response.json(searchIndex());
}
