// 앱이 시작하지 못했을 때 '여는 중…'에서 멈춰 보이지 않게, 새로 고치는 단추를 보여 준다.
// 예: 새 판으로 바뀌는 중에 옛 파일과 새 파일이 섞여 받아졌을 때, 파일을 받다가 연결이 끊겼을 때.
//
// 앱 코드(js/main.js)가 아예 돌지 못한 경우에도 일해야 하므로 따로 떨어진 파일이고, 다른 파일에 기대지 않는다.
// 앱은 시작에 성공하면 <html data-app="started"> 표시를 남긴다 (js/main.js 의 boot). 그 뒤로는 여기서 아무것도 하지 않는다.
(function () {
  var WAIT = 15000;
  var shown = false;

  function started() {
    return document.documentElement.getAttribute("data-app") === "started";
  }

  function show() {
    if (shown || started()) return;
    var view = document.getElementById("bootView");
    var text = document.getElementById("bootText");
    var retry = document.getElementById("bootRetry");
    // 화면이 아직 그려지기 전이면 나중 기회(아래의 시간 제한)에 다시 본다.
    if (!view || view.hidden || !text || !retry) return;
    shown = true;
    text.textContent = "앱을 여는 중에 문제가 생겼습니다. 화면을 새로 고쳐 주세요.";
    retry.hidden = false;
  }

  // 앱 코드나 그것이 불러오는 파일을 받지 못했거나(파일 쪽에서 나는 알림), 시작하다가 멈춘 경우(창 쪽에서 나는 알림)
  window.addEventListener(
    "error",
    function (event) {
      var target = event.target;
      if (target === window || (target && target.tagName === "SCRIPT")) show();
    },
    true,
  );
  window.addEventListener("unhandledrejection", function () {
    show();
  });
  // 아무 알림 없이 멈춘 경우. 아주 느린 연결에서 늦게라도 열리면 앱이 이 안내를 거둔다.
  setTimeout(show, WAIT);

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (target && target.id === "bootRetry") location.reload();
  });
})();
