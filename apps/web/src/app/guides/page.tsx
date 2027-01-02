import { pageMetadata } from "../../metadata";
import { SitePage } from "../../Pages";
import { guidesPage } from "../../site";

export const metadata = pageMetadata(guidesPage);

export default function Page() {
  return <SitePage page={guidesPage} />;
}
