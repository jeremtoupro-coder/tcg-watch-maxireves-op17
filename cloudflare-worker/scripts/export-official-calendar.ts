import { writeFile } from "node:fs/promises";
import { loadOfficialCalendar } from "../src/officialCalendar";
import config from "../config/opwatch-v1.json";

const { source, fetchedAt, sourcePages, catalogProducts } = await loadOfficialCalendar({
  sourceUrl: config.officialCatalogUrl,
  daysBefore: config.watchWindow.daysBeforeRelease,
  daysAfter: config.watchWindow.daysAfterRelease
});
await writeFile("official-calendar.json", JSON.stringify({ source, fetchedAt, sourcePages, catalogProducts }) + "\n");
console.log(`Verified ${catalogProducts.length} dated releases from ${sourcePages} pages.`);
