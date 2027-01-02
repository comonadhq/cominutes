import type { Metadata } from "next";
import { MissingPage } from "../Pages";

export const metadata: Metadata = {
  title: "Page not found | CoMinutes",
};

export default function NotFound() {
  return <MissingPage />;
}
