// Cadence embed helper: sizes each booking iframe (<iframe data-cadence …>) to its content
// and scrolls it into view when the booking moves to a new step.
(function () {
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!d || d.type !== "cadence:height" || typeof d.height !== "number") return;
    var frames = document.querySelectorAll("iframe[data-cadence]");
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      if (f.contentWindow !== e.source) continue;
      f.style.height = Math.max(200, Math.min(d.height, 4000)) + "px";
      if (d.top && f.getBoundingClientRect().top < 0) f.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  });
})();
