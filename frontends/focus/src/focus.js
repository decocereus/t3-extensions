// Runs in <head> so the saved choice applies before T3 Code paints.
const KEY = "focus-frontend:mode";
const root = document.documentElement;
const wide = matchMedia("(min-width: 768px)");
let on = localStorage.getItem(KEY) !== "off";

const button = document.createElement("button");
button.id = "focus-toggle";
button.type = "button";
button.addEventListener("click", () => {
  on = !on;
  localStorage.setItem(KEY, on ? "on" : "off");
  apply();
});

function apply() {
  root.toggleAttribute("data-focus-mode", on && wide.matches);
  button.textContent = on ? "Exit focus" : "Focus";
}

apply();
wide.addEventListener("change", apply);
document.addEventListener("DOMContentLoaded", () => document.body.append(button));
