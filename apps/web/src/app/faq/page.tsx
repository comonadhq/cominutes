import { pageMetadata } from "../../metadata";
import { SitePage } from "../../Pages";
import { faqPage } from "../../site";

export const metadata = pageMetadata(faqPage);

export default function Page() {
  return <SitePage page={faqPage} />;
}
