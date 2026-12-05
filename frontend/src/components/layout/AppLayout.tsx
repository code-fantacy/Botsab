import { useState, useEffect } from "react";
import { Outlet, Navigate, useLocation } from "react-router-dom";
import { Bot, Menu } from "lucide-react";
import { Sidebar } from "./Sidebar";
import { getMe } from "@/lib/api";

export function AppLayout() {
  const apiKey = localStorage.getItem("apiKey");
  const [status, setStatus] = useState(localStorage.getItem("status") ?? "active");
  // Phones: the menu is a drawer behind the ☰ button
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();

  useEffect(() => {
    if (!apiKey) return;
    getMe()
      .then(({ data }) => {
        localStorage.setItem("role", data.role);
        localStorage.setItem("status", data.status);
        localStorage.setItem("plan", data.plan);
        setStatus(data.status);
      })
      .catch(() => {});
  }, [apiKey]);

  // Close the drawer after navigating
  useEffect(() => setMenuOpen(false), [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  if (!apiKey) return <Navigate to="/login" replace />;
  if (status === "pending") return <Navigate to="/pending" replace />;

  return (
    <div className="flex h-[100dvh] overflow-hidden">
      <Sidebar className="hidden md:flex" />

      {menuOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <Sidebar className="w-[280px] shadow-xl" onClose={() => setMenuOpen(false)} />
          <button type="button" aria-label="Close menu" className="flex-1 bg-slate-900/45" onClick={() => setMenuOpen(false)} />
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-1.5 border-b bg-card px-1.5 md:hidden">
          <button
            type="button"
            aria-label="Open menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
            className="flex h-11 w-11 items-center justify-center rounded-md hover:bg-accent"
          >
            <Menu className="h-[22px] w-[22px]" />
          </button>
          <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
          <span className="text-lg font-bold">Botsab</span>
        </header>
        <main className="min-w-0 flex-1 overflow-y-auto bg-background p-4 md:p-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
