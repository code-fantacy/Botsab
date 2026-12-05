import { useState, useEffect } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { LayoutDashboard, Smartphone, Key, Webhook, LogOut, BookOpen, Users, ShieldCheck, Phone, List, Megaphone, Bot, MessageSquareText, MessagesSquare, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { logout } from "@/lib/api";

const BASE_LINKS = [
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/instances", label: "Instances", icon: Smartphone },
  { to: "/groups", label: "Groups", icon: Users },
  { to: "/contact-lists", label: "Contact Lists", icon: Phone },
  { to: "/group-lists", label: "Group Lists", icon: List },
  { to: "/campaigns", label: "Campaigns", icon: Megaphone },
  { to: "/keys", label: "API Keys", icon: Key },
  { to: "/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/docs", label: "API Docs", icon: BookOpen },
];

const ADMIN_LINK = { to: "/admin", label: "Admin", icon: ShieldCheck };
// Below Admin, for every user
const CHAT_LOGS_LINK = { to: "/chat-logs", label: "Chat Logs", icon: MessageSquareText };
const WHATSAPP_WEB_LINK = { to: "/whatsapp-web", label: "WhatsApp Web", icon: MessagesSquare };

/** The side menu: always shown on wide screens, a drawer on phones (with onClose). */
export function Sidebar({ className, onClose }: { className?: string; onClose?: () => void }) {
  const navigate = useNavigate();
  const [role, setRole] = useState(localStorage.getItem("role") ?? "user");

  // Re-read role after AppLayout hydrates it from the API
  useEffect(() => {
    const interval = setInterval(() => {
      const stored = localStorage.getItem("role") ?? "user";
      if (stored !== role) setRole(stored);
    }, 500);
    return () => clearInterval(interval);
  }, [role]);

  const isSuperadmin = role === "superadmin";
  const links = isSuperadmin ? [...BASE_LINKS, ADMIN_LINK, CHAT_LOGS_LINK, WHATSAPP_WEB_LINK]
    : [...BASE_LINKS, CHAT_LOGS_LINK, WHATSAPP_WEB_LINK];

  function handleLogout() {
    logout().catch(() => {}).finally(() => {
      localStorage.removeItem("apiKey");
      localStorage.removeItem("userId");
      localStorage.removeItem("role");
      localStorage.removeItem("status");
      localStorage.removeItem("plan");
      localStorage.removeItem("email");
      navigate("/login");
    });
  }

  return (
    <aside className={cn("flex h-full w-56 shrink-0 flex-col border-r bg-card", className)}>
      <div className="flex h-14 items-center border-b px-6 gap-2">
        <Bot className="h-5 w-5 text-primary" />
        <span className="text-lg font-bold">Botsab</span>
        {onClose && (
          <button
            type="button"
            aria-label="Close menu"
            onClick={onClose}
            className="-mr-4 ml-auto flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>
      <nav className="flex-1 space-y-1 overflow-y-auto p-3">
        {links.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            end={to === "/dashboard"}
            className={({ isActive }) =>
              cn(
                "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors max-md:min-h-11 max-md:text-[15px]",
                isActive
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              )
            }
          >
            <Icon className="h-4 w-4" />
            {label}
          </NavLink>
        ))}
      </nav>
      <div className="border-t p-3">
        <Button variant="ghost" size="sm" className="w-full justify-start gap-3 text-muted-foreground max-md:h-11" onClick={handleLogout}>
          <LogOut className="h-4 w-4" />
          Log out
        </Button>
      </div>
    </aside>
  );
}
