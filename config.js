// 개골저장소가 쓰는 Supabase 프로젝트 (개골튜브와 같은 프로젝트).
// 여기 적힌 열쇠는 공개용(anon) 열쇠다. 누구나 볼 수 있어도 되는 값이며,
// 데이터는 로그인과 줄 단위 보호 설정(RLS)으로 지킨다.
// service_role 열쇠는 절대 이 파일에 넣지 않는다.
window.GAEGOL_STORAGE_CONFIG = {
  supabaseUrl: "https://uhwqzujuerceoysiuupa.supabase.co",
  // 지식창고(읽을거리를 정리해 두는 비공개 저장소)의 GitHub 이름. 설정 화면의 안내 링크에 쓴다.
  wikiRepo: "halfgreen801/gaegol-wiki",
  supabaseAnonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVod3F6dWp1ZXJjZW95c2l1dXBhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODIyOTQ0NjcsImV4cCI6MjA5Nzg3MDQ2N30.n6gAeN28zZK3vEl3IYTWvwbkq5a_CJYVlwAtWYFS30o",
};
