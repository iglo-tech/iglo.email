export function AppTabs() {
  return (
    <nav className="app-tabs" aria-label="Applications">
      <a href="/_/admin">Admin</a>
      <a href="/_/inbox/" aria-current="true">
        Inbox
      </a>
    </nav>
  );
}
