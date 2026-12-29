// Back/forward cache can restore even a no-store document without a request. Hide
// a suspended operator screen until a new navigation has gone through the server.
window.addEventListener("pagehide", (event) => {
  if (event.persisted) {
    document.documentElement.style.display = "none";
  }
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    location.reload();
  }
});
