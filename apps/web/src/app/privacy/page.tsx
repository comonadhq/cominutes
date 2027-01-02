import { pageMetadata } from "../../metadata";
import { SitePage } from "../../Pages";
import { privacyPage } from "../../site";

export const metadata = pageMetadata(privacyPage);

export default function Page() {
  return <SitePage page={privacyPage} />;
}
