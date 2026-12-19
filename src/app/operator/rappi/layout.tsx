import { rappiOperator } from "./access";

export default async function RappiLayout({ children }: { children: React.ReactNode }) {
  await rappiOperator();
  return children;
}
