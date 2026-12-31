import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ACCOUNT_COOKIE, accountFromToken } from "@/lib/account";
import { ProspectAuthGate } from "@/components/ProspectAuthGate";

export default async function LoginPage() {
  const configured = Boolean(process.env.DATABASE_URL?.trim());
  const token = (await cookies()).get(ACCOUNT_COOKIE)?.value;
  const account = configured && token ? await accountFromToken(token).catch(() => null) : null;
  if (account) redirect("/");
  return <ProspectAuthGate configured={configured} />;
}
