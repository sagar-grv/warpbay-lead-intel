"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { OrganizerDashboard } from "./OrganizerDashboard";

export function ProspectDashboard({ account }: { account: { id: string; username: string } }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");

  async function signOut() {
    try {
      const response = await fetch("/api/account/logout", { method: "POST" });
      if (!response.ok) throw new Error("Logout failed");
      queryClient.clear();
      router.replace("/login");
      router.refresh();
    } catch {
      setNotice("Could not sign out. Please try again.");
    }
  }

  return <OrganizerDashboard account={account} onSignOut={() => void signOut()}
    accountNotice={notice} onDismissAccountNotice={() => setNotice("")} />;
}
