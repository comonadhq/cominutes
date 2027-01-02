try {
  const saved = localStorage.getItem("cominutes-theme");
  if (saved === "light" || saved === "dark")
    document.documentElement.dataset.mode = saved;
} catch {
  document.documentElement.removeAttribute("data-mode");
}
