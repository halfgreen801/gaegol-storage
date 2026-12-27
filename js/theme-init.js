// 화면이 그려지기 전에 밝기 설정을 적용한다 (깜빡임 방지).
(function () {
  try {
    var saved = localStorage.getItem("gaegol-storage:theme");
    if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
  } catch (error) {
    // 저장소를 못 쓰는 환경에서는 기기 설정을 따른다
  }
})();
