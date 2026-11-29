(() => {
  if (!document.querySelector("#world") || !document.querySelector("#tour")) {
    return false;
  }
  const style = document.createElement("style");
  style.textContent = "header, .left-hud, aside, #hover { display: none !important; }";
  document.head.append(style);
  return true;
})();
