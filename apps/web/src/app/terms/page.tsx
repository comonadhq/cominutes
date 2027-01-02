import { pageMetadata } from "../../metadata";
import { SitePage } from "../../Pages";
import { termsPage } from "../../site";

export const metadata = pageMetadata(termsPage);

export default function Page() {
  return <SitePage page={termsPage} />;
}
