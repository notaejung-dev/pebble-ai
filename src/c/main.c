// Pebble Time 2(emery)용 "AI" 워치앱
// 흐름: AI 목록 → 음성 받아쓰기 → 생각 중 화면 → 답변(스크롤) / 오류 화면
// 통신은 버튼을 눌렀을 때만 일어나며, 대기 중에는 아무것도 주고받지 않는다(배터리 절약).
#include <pebble.h>

// ---------- 상수 ----------
#define ANSWER_MAX   12800   // 답변 버퍼(바이트). 한글 약 4,000자 + "(이하 생략)"
#define QUESTION_MAX 512     // 받아쓰기 결과 버퍼
#define TOP_BAR_H    22      // 답변 화면 위쪽 검은 막대 높이
#define MARGIN       6       // 글자 좌우 여백

// 폰(PebbleKit JS)과 약속한 명령·상태 값
#define CMD_ASK        1     // 시계 → 폰: 질문 보내기
#define CMD_FETCH      2     // 시계 → 폰: "받은 답" 하나 보여 달라
#define CMD_CANCEL     3     // 시계 → 폰: 취소(듣기 취소는 녹음 버림, 기다리기 취소는 답을 나중에 받은 답으로)
#define CMD_LISTEN_END 4     // 시계 → 폰: 녹음 끝, 이 녹음으로 질문해 달라
#define STATUS_CHUNK   0     // 폰 → 시계: 답변 조각
#define STATUS_NO_PC   1     // 폰 → 시계: PC 연결 안 됨(질문은 폰에 저장, 연결되면 자동 전송)
#define STATUS_ERROR   2     // 폰 → 시계: 그 밖의 오류(ERRMSG에 설명)
#define STATUS_COUNT   3     // 폰 → 시계: 받은 답 개수(COUNT), 새로 들어왔으면 ISNEW=1
#define STATUS_STOP_MIC 4    // 폰 → 시계: 말이 끝났으니 마이크를 꺼라(ERRMSG가 있으면 말소리 없음)
#define LISTEN_MAX_MS  65000 // 듣기 최대 시간(폰이 끄라고 못 알려 줄 때 대비)

// ---------- AI 목록 ----------
enum { AI_CLAUDE = 0, AI_GEMINI = 1, AI_MUSE = 2, AI_PICKLE = 3, AI_COUNT = 4 };
static const char *AI_NAMES[AI_COUNT] = { "클로드", "제미나이", "Muse (실험)", "피클 (실험)" };
static const char *AI_SHORT[AI_COUNT] = { "클로드", "제미나이", "Muse", "피클" };

// AI별 모델 (첫 번째가 기본). 폰·PC와는 번호(0, 1)로 주고받는다.
#define MODEL_COUNT 2
static const char *MODEL_NAMES[2][MODEL_COUNT] = {
  { "Sonnet 5.5", "Opus 5.5" },        // 클로드
  { "3.5 Flash", "4 Hydrogen" },       // 제미나이
};
static const char *MODEL_SHORT[2][MODEL_COUNT] = {
  { "Sonnet", "Opus" },
  { "Flash", "Hydrogen" },
};

// ---------- 화면(창)과 레이어 ----------
static Window *s_menu_window, *s_model_window, *s_listen_window, *s_wait_window, *s_answer_window, *s_msg_window;
static Layer *s_listen_layer;
static MenuLayer *s_menu_layer, *s_model_menu;
static StatusBarLayer *s_model_status;
static StatusBarLayer *s_status_bar;
static TextLayer *s_wait_dots, *s_wait_title, *s_wait_sub;
static Layer *s_top_bar;
static ScrollLayer *s_scroll;
static TextLayer *s_q_layer, *s_a_layer;
static TextLayer *s_msg_icon, *s_msg_text;

// ---------- 상태 ----------
static DictationSession *s_dictation;
static int  s_ai = AI_CLAUDE;          // 지금 대화 중인 AI
static int  s_model = 0;               // 지금 대화 중인 모델 번호(MODEL_NAMES의 두 번째 칸)
static char s_ai_label[32];            // "클로드 Opus" 같은 화면 표시용 이름

// 화면 위쪽 등에 쓰는 "AI 이름 + 모델" 글자 만들기
static const char *ai_label(void) {
  if (s_ai <= AI_GEMINI) {
    snprintf(s_ai_label, sizeof(s_ai_label), "%s %s", AI_SHORT[s_ai], MODEL_SHORT[s_ai][s_model]);
  } else {
    snprintf(s_ai_label, sizeof(s_ai_label), "%s", AI_SHORT[s_ai]);
  }
  return s_ai_label;
}
static bool s_new_conv = true;         // true면 새 대화, false면 이전 대화 이어가기
static int  s_req_id = 0;              // 요청 번호(늦게 온 옛 답을 걸러 내는 용도)
static bool s_waiting = false;         // 답을 기다리는 중인지
static char s_question[QUESTION_MAX];
static char s_answer[ANSWER_MAX];
static size_t s_answer_len = 0;
static char s_msg_buf[160];
static char s_page_buf[16];
static int  s_page = 1, s_pages = 1;
static int  s_late_count = 0;          // 폰에 쌓여 있는 "받은 답" 개수
static bool s_fetching = false;        // 지금 기다리는 것이 "받은 답" 불러오기인지
static char s_late_label[24];
static bool s_listening = false;       // 시계 마이크 소리를 폰으로 보내는 중인지
static bool s_mic_started = false;     // 폰이 마이크 스트림을 받아들였는지
static AppTimer *s_listen_timer = NULL;

// 메뉴 맨 위에 "받은 답 N개" 줄이 있으면 1, 없으면 0
static int late_rows(void) { return s_late_count > 0 ? 1 : 0; }

// ---------- 함수 미리 선언 ----------
static void start_dictation(void);
static void start_listening(void);
static void show_answer(void);
static void show_message(const char *icon, const char *text);

// =====================================================================
// 공통: 창 띄우기/내리기 도우미
// =====================================================================

// 창이 화면 스택에 있으면 내린다(애니메이션 없이)
static void remove_if_shown(Window *w) {
  if (w && window_stack_contains_window(w)) {
    window_stack_remove(w, false);
  }
}

// =====================================================================
// 1. AI 선택 화면 (MenuLayer)
// =====================================================================

// 메뉴 줄 수
static uint16_t menu_rows(MenuLayer *ml, uint16_t section, void *ctx) {
  return AI_COUNT + late_rows();
}

// 메뉴 한 줄 높이
static int16_t menu_row_height(MenuLayer *ml, MenuIndex *idx, void *ctx) {
  return 44;
}

// 메뉴 한 줄 그리기
static void menu_draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *data) {
  if (late_rows() && idx->row == 0) {
    snprintf(s_late_label, sizeof(s_late_label), "받은 답 %d개", s_late_count);
    menu_cell_basic_draw(ctx, cell, s_late_label, NULL, NULL);
    return;
  }
  menu_cell_basic_draw(ctx, cell, AI_NAMES[idx->row - late_rows()], NULL, NULL);
}

static void send_fetch(void);

// 가운데 버튼: AI 선택 (또는 받은 답 보기)
static void menu_select(MenuLayer *ml, MenuIndex *idx, void *ctx) {
  if (late_rows() && idx->row == 0) {
    send_fetch();
    return;
  }
  int ai = idx->row - late_rows();
  if (ai == AI_MUSE || ai == AI_PICKLE) {
    // Muse·피클은 앱 대화가 아니라 시계 알림의 음성 답장으로 실험한다
    snprintf(s_msg_buf, sizeof(s_msg_buf),
             "%s는 시계 알림에서 음성 답장으로 대화합니다.\n(실험 중)", AI_SHORT[ai]);
    show_message("i", s_msg_buf);
    return;
  }
  s_ai = ai;
  window_stack_push(s_model_window, true);   // 다음 단계: 모델 고르기
}

// =====================================================================
// 1-1. 모델 선택 화면 (클로드: Sonnet/Opus, 제미나이: Flash/Hydrogen)
// =====================================================================

static uint16_t model_rows(MenuLayer *ml, uint16_t section, void *ctx) {
  return MODEL_COUNT;
}

static void model_draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *data) {
  menu_cell_basic_draw(ctx, cell, MODEL_NAMES[s_ai][idx->row], NULL, NULL);
}

// 위쪽 머리글에 어느 AI의 모델인지 표시
static int16_t model_header_height(MenuLayer *ml, uint16_t section, void *ctx) {
  return 26;
}
static void model_draw_header(GContext *ctx, const Layer *cell, uint16_t section, void *data) {
  GRect b = layer_get_bounds(cell);
  graphics_context_set_text_color(ctx, GColorDarkGray);
  graphics_draw_text(ctx, AI_SHORT[s_ai], fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(MARGIN * 2, 0, b.size.w - MARGIN * 4, 24),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

// 가운데 버튼: 모델을 고르고 바로 듣기 시작 (새 대화)
static void model_select(MenuLayer *ml, MenuIndex *idx, void *ctx) {
  s_model = idx->row;
  s_new_conv = true;
  start_listening();
}

static void model_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);
  s_model_status = status_bar_layer_create();
  status_bar_layer_set_colors(s_model_status, GColorBlack, GColorWhite);
  layer_add_child(root, status_bar_layer_get_layer(s_model_status));

  s_model_menu = menu_layer_create(GRect(0, STATUS_BAR_LAYER_HEIGHT, b.size.w, b.size.h - STATUS_BAR_LAYER_HEIGHT));
  menu_layer_set_callbacks(s_model_menu, NULL, (MenuLayerCallbacks) {
    .get_num_rows = model_rows,
    .get_cell_height = menu_row_height,
    .get_header_height = model_header_height,
    .draw_header = model_draw_header,
    .draw_row = model_draw_row,
    .select_click = model_select,
  });
  menu_layer_set_highlight_colors(s_model_menu, GColorBlack, GColorWhite);
  menu_layer_set_click_config_onto_window(s_model_menu, window);   // 왼쪽 버튼: AI 목록으로
  layer_add_child(root, menu_layer_get_layer(s_model_menu));
}

// 들어올 때마다 첫 번째(기본) 모델이 선택되도록
static void model_window_appear(Window *window) {
  menu_layer_reload_data(s_model_menu);
  menu_layer_set_selected_index(s_model_menu, MenuIndex(0, 0), MenuRowAlignCenter, false);
}

static void model_window_unload(Window *window) {
  menu_layer_destroy(s_model_menu);
  status_bar_layer_destroy(s_model_status);
}



static void menu_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);

  // 위쪽 시계 표시줄(시간)
  s_status_bar = status_bar_layer_create();
  status_bar_layer_set_colors(s_status_bar, GColorBlack, GColorWhite);
  layer_add_child(root, status_bar_layer_get_layer(s_status_bar));

  // AI 목록
  GRect mb = GRect(0, STATUS_BAR_LAYER_HEIGHT, b.size.w, b.size.h - STATUS_BAR_LAYER_HEIGHT);
  s_menu_layer = menu_layer_create(mb);
  menu_layer_set_callbacks(s_menu_layer, NULL, (MenuLayerCallbacks) {
    .get_num_rows = menu_rows,
    .get_cell_height = menu_row_height,
    .draw_row = menu_draw_row,
    .select_click = menu_select,
  });
  menu_layer_set_highlight_colors(s_menu_layer, GColorBlack, GColorWhite);
  menu_layer_set_click_config_onto_window(s_menu_layer, window);  // 위·아래 이동, 가운데 선택, 왼쪽은 앱 종료
  layer_add_child(root, menu_layer_get_layer(s_menu_layer));
}

static void menu_window_unload(Window *window) {
  menu_layer_destroy(s_menu_layer);
  status_bar_layer_destroy(s_status_bar);
}

// =====================================================================
// 2. 음성 받아쓰기 (Pebble 기본 받아쓰기 화면 사용)
// =====================================================================

// 질문을 폰으로 보낸다
static void send_question(void) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    show_message("!", "폰 연결 안 됨");
    return;
  }
  s_req_id++;
  dict_write_int32(out, MESSAGE_KEY_CMD, CMD_ASK);
  dict_write_int32(out, MESSAGE_KEY_REQID, s_req_id);
  dict_write_int32(out, MESSAGE_KEY_AI, s_ai);
  dict_write_int32(out, MESSAGE_KEY_MODEL, s_model);
  dict_write_int32(out, MESSAGE_KEY_NEWCONV, s_new_conv ? 1 : 0);
  dict_write_cstring(out, MESSAGE_KEY_TEXT, s_question);
  if (app_message_outbox_send() != APP_MSG_OK) {
    show_message("!", "폰 연결 안 됨");
    return;
  }
  s_waiting = true;
  s_fetching = false;
  s_answer_len = 0;
  s_answer[0] = '\0';

  // 이전 답변 화면·모델 선택 화면은 내리고 "생각 중" 화면을 띄운다 (뒤로 가면 AI 목록)
  remove_if_shown(s_answer_window);
  remove_if_shown(s_model_window);
  window_stack_push(s_wait_window, true);
}

// "받은 답" 하나를 폰에서 불러온다
static void send_fetch(void) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) return;
  s_req_id++;
  dict_write_int32(out, MESSAGE_KEY_CMD, CMD_FETCH);
  dict_write_int32(out, MESSAGE_KEY_REQID, s_req_id);
  if (app_message_outbox_send() != APP_MSG_OK) return;
  s_waiting = true;
  s_fetching = true;
  s_answer_len = 0;
  s_answer[0] = '\0';
  window_stack_push(s_wait_window, true);
}

// 기다리기를 취소했다고 폰에 알림 → 그 답은 나중에 "받은 답"으로 들어온다
static void send_cancel(void) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) return;
  dict_write_int32(out, MESSAGE_KEY_CMD, CMD_CANCEL);
  dict_write_int32(out, MESSAGE_KEY_REQID, s_req_id);
  app_message_outbox_send();
}

// 받아쓰기가 끝났을 때 호출됨
static void dictation_done(DictationSession *session, DictationSessionStatus status,
                           char *transcription, void *ctx) {
  if (status != DictationSessionStatusSuccess || !transcription || !transcription[0]) {
    return;  // 취소·인식 실패 시에는 원래 화면 그대로
  }
  strncpy(s_question, transcription, sizeof(s_question) - 1);
  s_question[sizeof(s_question) - 1] = '\0';
  send_question();
}

static void start_dictation(void) {
  if (!s_dictation) {
    show_message("!", "이 시계에서는 음성 입력을 쓸 수 없습니다");
    return;
  }
  dictation_session_start(s_dictation);
}

// =====================================================================
// 2-1. 시계 마이크 → 폰 → PC(Soniox) 방식의 듣기
//      마이크를 쓸 수 없으면(권한 거부·펌웨어 미지원) Pebble 기본 받아쓰기로 넘어간다
// =====================================================================

// "듣는 중" 화면 그리기: 원, 제목, AI 이름, 버튼 안내 (아래쪽 "Listening" 표시는 피해서 배치)
static void listen_draw(Layer *layer, GContext *ctx) {
  GRect b = layer_get_unobstructed_bounds(layer);
  int cx = b.size.w / 2;
  int top = b.origin.y + b.size.h / 2 - 70;
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_context_set_stroke_width(ctx, 3);
  graphics_draw_circle(ctx, GPoint(cx, top + 22), 18);
  if (s_mic_started) {   // 폰이 소리를 받기 시작하면 원 안을 채움
    graphics_context_set_fill_color(ctx, GColorOrange);
    graphics_fill_circle(ctx, GPoint(cx, top + 22), 9);
  }
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, "듣는 중…", fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(0, top + 46, b.size.w, 30), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
  graphics_context_set_text_color(ctx, GColorDarkGray);
  graphics_draw_text(ctx, ai_label(), fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(0, top + 76, b.size.w, 24), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
  graphics_draw_text(ctx, "가운데: 끝  ·  왼쪽: 취소", fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(0, top + 104, b.size.w, 20), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
}

// 마이크 끄기 (켜져 있을 때만)
static void mic_off(void) {
  if (s_listen_timer) { app_timer_cancel(s_listen_timer); s_listen_timer = NULL; }
#if defined(PBL_MICROPHONE) && !defined(PBL_SDK_FROZEN)
  if (mic_stream_to_phone_is_active()) mic_stream_to_phone_stop();
#endif
}

// 말 끝: 마이크를 끄고 폰에 "이 녹음으로 질문해" 보낸 뒤 "생각 중" 화면으로
static void finish_listening(void) {
  if (!s_listening) return;
  s_listening = false;
  mic_off();
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    show_message("!", "폰 연결 안 됨");
    return;
  }
  s_req_id++;
  dict_write_int32(out, MESSAGE_KEY_CMD, CMD_LISTEN_END);
  dict_write_int32(out, MESSAGE_KEY_REQID, s_req_id);
  dict_write_int32(out, MESSAGE_KEY_AI, s_ai);
  dict_write_int32(out, MESSAGE_KEY_MODEL, s_model);
  dict_write_int32(out, MESSAGE_KEY_NEWCONV, s_new_conv ? 1 : 0);
  if (app_message_outbox_send() != APP_MSG_OK) {
    show_message("!", "폰 연결 안 됨");
    return;
  }
  s_waiting = true;
  s_fetching = false;
  s_question[0] = '\0';              // 질문 글자는 PC가 알아들은 내용으로 나중에 채워짐
  s_answer_len = 0;
  s_answer[0] = '\0';
  remove_if_shown(s_listen_window);
  remove_if_shown(s_model_window);
  window_stack_push(s_wait_window, true);
}

// 듣기 취소: 마이크를 끄고 폰에 녹음을 버리라고 알림
static void cancel_listening(void) {
  if (!s_listening) return;
  s_listening = false;
  mic_off();
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_int32(out, MESSAGE_KEY_CMD, CMD_CANCEL);
    dict_write_int32(out, MESSAGE_KEY_REQID, 0);
    app_message_outbox_send();
  }
}

// 최대 듣기 시간이 지나면 자동으로 끝
static void listen_timeout(void *ctx) {
  s_listen_timer = NULL;
  finish_listening();
}

#if defined(PBL_MICROPHONE) && !defined(PBL_SDK_FROZEN)
// 폰이 마이크 스트림을 받아들임
static void mic_started(void *ctx) {
  s_mic_started = true;
  if (s_listen_layer) layer_mark_dirty(s_listen_layer);
}

// 마이크가 멈춤 (알림이 떠서 화면을 잃었거나, 폰이 거절했거나, 오류)
static void mic_stopped(MicStreamStopReason reason, void *ctx) {
  if (!s_listening) return;
  if (!s_mic_started) {
    // 폰이 처음부터 거절(마이크 권한 없음 등) → 기본 받아쓰기로 전환
    s_listening = false;
    if (s_listen_timer) { app_timer_cancel(s_listen_timer); s_listen_timer = NULL; }
    remove_if_shown(s_listen_window);
    start_dictation();
    return;
  }
  finish_listening();   // 듣던 도중 멈추면 거기까지 들은 내용으로 질문
}
#endif

static void start_listening(void) {
#if defined(PBL_MICROPHONE) && !defined(PBL_SDK_FROZEN)
  s_mic_started = false;
  MicStreamStartResult r = mic_stream_to_phone_start((MicStreamHandlers) {
    .started = mic_started,
    .stopped = mic_stopped,
  }, NULL);
  if (r != MicStreamStartOk) {
    start_dictation();        // 마이크를 쓸 수 없으면 기본 받아쓰기
    return;
  }
  s_listening = true;
  remove_if_shown(s_answer_window);
  window_stack_push(s_listen_window, true);
  s_listen_timer = app_timer_register(LISTEN_MAX_MS, listen_timeout, NULL);
#else
  start_dictation();
#endif
}

// 듣기 화면 버튼: 가운데 = 끝 (왼쪽은 기본 동작으로 화면을 닫으며 취소)
static void listen_select_click(ClickRecognizerRef rec, void *ctx) {
  finish_listening();
}
static void listen_click_config(void *ctx) {
  window_single_click_subscribe(BUTTON_ID_SELECT, listen_select_click);
}

static void listen_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_listen_layer = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_listen_layer, listen_draw);
  layer_add_child(root, s_listen_layer);
  window_set_click_config_provider(window, listen_click_config);
}

// 왼쪽 버튼으로 닫히면 = 취소
static void listen_window_unload(Window *window) {
  cancel_listening();
  layer_destroy(s_listen_layer);
  s_listen_layer = NULL;
}

// =====================================================================
// 3. 생각 중(대기) 화면
// =====================================================================

static void wait_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);
  int cy = b.size.h / 2;

  s_wait_dots = text_layer_create(GRect(0, cy - 50, b.size.w, 30));
  text_layer_set_text(s_wait_dots, "• • •");
  text_layer_set_font(s_wait_dots, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD));
  text_layer_set_text_alignment(s_wait_dots, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_wait_dots));

  s_wait_title = text_layer_create(GRect(0, cy - 18, b.size.w, 30));
  text_layer_set_text(s_wait_title, "생각 중…");
  text_layer_set_font(s_wait_title, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD));
  text_layer_set_text_alignment(s_wait_title, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_wait_title));

  s_wait_sub = text_layer_create(GRect(0, cy + 14, b.size.w, 24));
  text_layer_set_text(s_wait_sub, AI_SHORT[s_ai]);
  text_layer_set_font(s_wait_sub, fonts_get_system_font(FONT_KEY_GOTHIC_18));
  text_layer_set_text_color(s_wait_sub, GColorDarkGray);
  text_layer_set_text_alignment(s_wait_sub, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_wait_sub));
}

// 대기 화면 글자는 보일 때마다 갱신 (AI 이름 또는 받은 답 불러오기)
static void wait_window_appear(Window *window) {
  text_layer_set_text(s_wait_title, s_fetching ? "불러오는 중…" : "생각 중…");
  text_layer_set_text(s_wait_sub, s_fetching ? "받은 답" : ai_label());
}

// 왼쪽 버튼으로 대기 화면을 나가면 = 취소. 질문의 답은 나중에 "받은 답"으로 들어온다.
static void wait_window_unload(Window *window) {
  if (s_waiting && !s_fetching) {
    send_cancel();
  }
  s_waiting = false;
  text_layer_destroy(s_wait_dots);
  text_layer_destroy(s_wait_title);
  text_layer_destroy(s_wait_sub);
}

// =====================================================================
// 4. 답변 화면 (위쪽 막대 + 스크롤되는 질문/답변)
// =====================================================================

// 위쪽 검은 막대: 왼쪽에 AI 이름, 오른쪽에 쪽 번호
static void top_bar_draw(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, b, 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorWhite);
  GFont f = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  graphics_draw_text(ctx, ai_label(), f, GRect(MARGIN, 2, b.size.w * 2 / 3, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  snprintf(s_page_buf, sizeof(s_page_buf), "%d/%d", s_page, s_pages);
  graphics_draw_text(ctx, s_page_buf, f, GRect(b.size.w * 2 / 3, 2, b.size.w / 3 - MARGIN, 18),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

// 한 번 누를 때 움직이는 거리 = 화면 높이에서 한 줄(약 22px)을 뺀 값 → 줄이 겹쳐 보여서 놓치지 않음
static int scroll_step(void) {
  GRect f = layer_get_frame(scroll_layer_get_layer(s_scroll));
  int step = f.size.h - 22;
  return step > 20 ? step : 20;
}

// 쪽 번호 다시 계산
static void update_page(void) {
  GRect f = layer_get_frame(scroll_layer_get_layer(s_scroll));
  GSize content = scroll_layer_get_content_size(s_scroll);
  int step = scroll_step();
  int extra = content.h - f.size.h;                       // 화면 밖으로 넘친 높이
  s_pages = extra > 0 ? 1 + (extra + step - 1) / step : 1;
  int offset = -scroll_layer_get_content_offset(s_scroll).y;
  s_page = 1 + (offset + step - 1) / step;
  if (s_page > s_pages) s_page = s_pages;
  layer_mark_dirty(s_top_bar);
}

// 위 버튼: 한 화면 위로
static void up_click(ClickRecognizerRef rec, void *ctx) {
  GPoint o = scroll_layer_get_content_offset(s_scroll);
  o.y += scroll_step();
  if (o.y > 0) o.y = 0;
  scroll_layer_set_content_offset(s_scroll, o, true);
}

// 아래 버튼: 한 화면 아래로
static void down_click(ClickRecognizerRef rec, void *ctx) {
  GRect f = layer_get_frame(scroll_layer_get_layer(s_scroll));
  GSize content = scroll_layer_get_content_size(s_scroll);
  int min_y = f.size.h - content.h;     // 맨 아래까지 내렸을 때의 위치
  if (min_y > 0) min_y = 0;
  GPoint o = scroll_layer_get_content_offset(s_scroll);
  o.y -= scroll_step();
  if (o.y < min_y) o.y = min_y;
  scroll_layer_set_content_offset(s_scroll, o, true);
}

// 가운데 버튼: 같은 AI에게 이어서 말하기
static void answer_select_click(ClickRecognizerRef rec, void *ctx) {
  s_new_conv = false;
  start_listening();
}

// 스크롤 레이어가 기본 버튼 설정을 한 뒤에 불림 → 위·아래·가운데를 우리 방식으로 덮어쓴다
static void answer_click_config(void *ctx) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 150, up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 150, down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, answer_select_click);
}

// 스크롤 위치가 바뀌면 쪽 번호 갱신
static void scroll_changed(ScrollLayer *sl, void *ctx) {
  update_page();
}

static void answer_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);

  s_top_bar = layer_create(GRect(0, 0, b.size.w, TOP_BAR_H));
  layer_set_update_proc(s_top_bar, top_bar_draw);
  layer_add_child(root, s_top_bar);

  s_scroll = scroll_layer_create(GRect(0, TOP_BAR_H, b.size.w, b.size.h - TOP_BAR_H));
  scroll_layer_set_shadow_hidden(s_scroll, true);
  scroll_layer_set_callbacks(s_scroll, (ScrollLayerCallbacks) {
    .click_config_provider = answer_click_config,
    .content_offset_changed_handler = scroll_changed,
  });
  scroll_layer_set_click_config_onto_window(s_scroll, window);
  layer_add_child(root, scroll_layer_get_layer(s_scroll));

  // 질문(회색, 작은 글씨)
  s_q_layer = text_layer_create(GRect(MARGIN, 4, b.size.w - MARGIN * 2, 2000));
  text_layer_set_font(s_q_layer, fonts_get_system_font(FONT_KEY_GOTHIC_14));
  text_layer_set_text_color(s_q_layer, GColorDarkGray);
  scroll_layer_add_child(s_scroll, text_layer_get_layer(s_q_layer));

  // 답변(본문)
  s_a_layer = text_layer_create(GRect(MARGIN, 0, b.size.w - MARGIN * 2, 2000));
  text_layer_set_font(s_a_layer, fonts_get_system_font(FONT_KEY_GOTHIC_18));
  scroll_layer_add_child(s_scroll, text_layer_get_layer(s_a_layer));
}

// 답변 화면이 보일 때마다 글 배치와 높이를 다시 계산
static void answer_window_appear(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);
  int w = b.size.w - MARGIN * 2;

  static char q_buf[QUESTION_MAX + 4];
  snprintf(q_buf, sizeof(q_buf), "Q. %s", s_question);
  text_layer_set_text(s_q_layer, q_buf);
  layer_set_frame(text_layer_get_layer(s_q_layer), GRect(MARGIN, 4, w, 2000));
  GSize qs = text_layer_get_content_size(s_q_layer);
  int q_h = qs.h + 6;
  layer_set_frame(text_layer_get_layer(s_q_layer), GRect(MARGIN, 4, w, q_h));

  text_layer_set_text(s_a_layer, s_answer);
  int a_top = 4 + q_h + 6;
  layer_set_frame(text_layer_get_layer(s_a_layer), GRect(MARGIN, a_top, w, 30000));
  GSize as = text_layer_get_content_size(s_a_layer);
  int a_h = as.h + 10;
  layer_set_frame(text_layer_get_layer(s_a_layer), GRect(MARGIN, a_top, w, a_h));

  scroll_layer_set_content_size(s_scroll, GSize(b.size.w, a_top + a_h + 10));
  scroll_layer_set_content_offset(s_scroll, GPointZero, false);  // 항상 맨 위부터
  update_page();
}

static void answer_window_unload(Window *window) {
  text_layer_destroy(s_q_layer);
  text_layer_destroy(s_a_layer);
  scroll_layer_destroy(s_scroll);
  layer_destroy(s_top_bar);
}

// 답을 다 받았을 때: 대기 화면을 내리고 답변 화면을 띄운 뒤 짧게 1번 진동
static void show_answer(void) {
  s_waiting = false;
  remove_if_shown(s_wait_window);
  remove_if_shown(s_answer_window);
  window_stack_push(s_answer_window, true);
  vibes_short_pulse();
}

// =====================================================================
// 5. 안내·오류 화면 ("PC 연결 안 됨" 등)
// =====================================================================

static void msg_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);

  s_msg_icon = text_layer_create(GRect(0, b.size.h / 2 - 60, b.size.w, 40));
  text_layer_set_font(s_msg_icon, fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD));
  text_layer_set_text_alignment(s_msg_icon, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_msg_icon));

  s_msg_text = text_layer_create(GRect(MARGIN * 2, b.size.h / 2 - 18, b.size.w - MARGIN * 4, 100));
  text_layer_set_font(s_msg_text, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
  text_layer_set_text_alignment(s_msg_text, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_msg_text));
}

static void msg_window_unload(Window *window) {
  text_layer_destroy(s_msg_icon);
  text_layer_destroy(s_msg_text);
}

static char s_msg_icon_buf[4];
static char s_msg_text_buf[160];

// 안내·오류 화면 띄우기. 왼쪽 버튼을 누르면 AI 목록으로 돌아간다.
static void show_message(const char *icon, const char *text) {
  s_waiting = false;
  strncpy(s_msg_icon_buf, icon, sizeof(s_msg_icon_buf) - 1);
  strncpy(s_msg_text_buf, text, sizeof(s_msg_text_buf) - 1);
  remove_if_shown(s_listen_window);
  remove_if_shown(s_wait_window);
  remove_if_shown(s_answer_window);
  remove_if_shown(s_msg_window);
  window_stack_push(s_msg_window, true);
  text_layer_set_text(s_msg_icon, s_msg_icon_buf);
  text_layer_set_text(s_msg_text, s_msg_text_buf);
}

// =====================================================================
// 폰에서 온 메시지 처리
// =====================================================================

// 받은 답 개수가 바뀌었을 때: 메뉴 줄을 다시 그리고, 클로드 쪽 선택 위치가 밀리지 않게 맞춘다
static void update_late_count(int count, bool is_new) {
  int old_rows = late_rows();
  s_late_count = count;
  if (s_menu_layer && window_stack_contains_window(s_menu_window)) {
    MenuIndex sel = menu_layer_get_selected_index(s_menu_layer);
    menu_layer_reload_data(s_menu_layer);
    int row = (int)sel.row + (late_rows() - old_rows);
    if (row < 0) row = 0;
    menu_layer_set_selected_index(s_menu_layer, MenuIndex(0, row), MenuRowAlignCenter, false);
  }
  if (is_new) vibes_short_pulse();   // 새 답이 들어오면 짧게 진동
}

static void inbox_received(DictionaryIterator *iter, void *ctx) {
  Tuple *t_req = dict_find(iter, MESSAGE_KEY_REQID);
  Tuple *t_status = dict_find(iter, MESSAGE_KEY_STATUS);
  if (!t_req || !t_status) return;
  int status = t_status->value->int32;

  // 받은 답 개수는 언제든 반영
  if (status == STATUS_COUNT) {
    Tuple *t_count = dict_find(iter, MESSAGE_KEY_COUNT);
    Tuple *t_new = dict_find(iter, MESSAGE_KEY_ISNEW);
    update_late_count(t_count ? t_count->value->int32 : 0, t_new && t_new->value->int32 == 1);
    return;
  }

  // 폰이 "말이 끝났다"고 알림 → 마이크 끄고 질문 보내기 (말소리가 없었으면 취소)
  if (status == STATUS_STOP_MIC) {
    if (!s_listening) return;
    Tuple *t_err = dict_find(iter, MESSAGE_KEY_ERRMSG);
    if (t_err) {
      cancel_listening();
      show_message("!", t_err->value->cstring);
    } else {
      finish_listening();
    }
    return;
  }

  // 취소했거나 예전 요청에 대한 답이면 무시
  if (!s_waiting || (int)t_req->value->int32 != s_req_id) return;

  if (status == STATUS_NO_PC) {
    show_message("!", "PC 연결 안 됨\n연결되면 자동 전송");
    return;
  }
  if (status == STATUS_ERROR) {
    Tuple *t_err = dict_find(iter, MESSAGE_KEY_ERRMSG);
    show_message("!", t_err ? t_err->value->cstring : "답을 받지 못했습니다");
    return;
  }

  // 답변 조각을 이어 붙인다
  Tuple *t_idx = dict_find(iter, MESSAGE_KEY_IDX);
  Tuple *t_total = dict_find(iter, MESSAGE_KEY_TOTAL);
  Tuple *t_chunk = dict_find(iter, MESSAGE_KEY_CHUNK);
  if (!t_idx || !t_total || !t_chunk) return;

  int idx = t_idx->value->int32;
  int total = t_total->value->int32;
  if (idx == 0) {
    s_answer_len = 0;
    s_answer[0] = '\0';
    // 첫 조각에는 어느 AI의 답인지와 질문이 함께 온다 (받은 답을 볼 때 필요)
    Tuple *t_ai = dict_find(iter, MESSAGE_KEY_AI);
    Tuple *t_q = dict_find(iter, MESSAGE_KEY_TEXT);
    if (t_ai && t_ai->value->int32 >= 0 && t_ai->value->int32 < AI_COUNT) s_ai = t_ai->value->int32;
    Tuple *t_model = dict_find(iter, MESSAGE_KEY_MODEL);
    s_model = (t_model && t_model->value->int32 >= 0 && t_model->value->int32 < MODEL_COUNT) ? t_model->value->int32 : 0;
    if (t_q) {
      strncpy(s_question, t_q->value->cstring, sizeof(s_question) - 1);
      s_question[sizeof(s_question) - 1] = '\0';
    }
  }
  size_t n = strlen(t_chunk->value->cstring);
  if (s_answer_len + n >= ANSWER_MAX) {
    n = ANSWER_MAX - 1 - s_answer_len;   // 넘치면 자름(폰에서 미리 잘라 보내므로 보통 일어나지 않음)
  }
  memcpy(s_answer + s_answer_len, t_chunk->value->cstring, n);
  s_answer_len += n;
  s_answer[s_answer_len] = '\0';

  if (idx >= total - 1) {
    show_answer();
  }
}

// 폰으로 보내기 실패 (시계와 폰 사이 블루투스 문제)
static void outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *ctx) {
  if (s_waiting) {
    show_message("!", "폰 연결 안 됨");
  }
}

// =====================================================================
// 앱 시작·종료
// =====================================================================

static Window *make_window(WindowHandlers h) {
  Window *w = window_create();
  window_set_window_handlers(w, h);
  return w;
}

static void init(void) {
  // 폰과 주고받을 통로 열기(받는 쪽은 가능한 최대 크기)
  app_message_register_inbox_received(inbox_received);
  app_message_register_outbox_failed(outbox_failed);
  app_message_open(app_message_inbox_size_maximum(), 1024);

  // 받아쓰기: 확인 화면 없이 말이 끝나면 바로 전송
  s_dictation = dictation_session_create(QUESTION_MAX, dictation_done, NULL);
  if (s_dictation) {
    dictation_session_enable_confirmation(s_dictation, false);
  }

  s_menu_window = make_window((WindowHandlers) { .load = menu_window_load, .unload = menu_window_unload });
  s_model_window = make_window((WindowHandlers) { .load = model_window_load, .appear = model_window_appear,
                                                  .unload = model_window_unload });
  s_listen_window = make_window((WindowHandlers) { .load = listen_window_load, .unload = listen_window_unload });
  s_wait_window = make_window((WindowHandlers) { .load = wait_window_load, .appear = wait_window_appear,
                                                 .unload = wait_window_unload });
  s_answer_window = make_window((WindowHandlers) { .load = answer_window_load, .appear = answer_window_appear,
                                                   .unload = answer_window_unload });
  s_msg_window = make_window((WindowHandlers) { .load = msg_window_load, .unload = msg_window_unload });

  window_stack_push(s_menu_window, true);
}

static void deinit(void) {
  mic_off();
  if (s_dictation) dictation_session_destroy(s_dictation);
  window_destroy(s_msg_window);
  window_destroy(s_answer_window);
  window_destroy(s_wait_window);
  window_destroy(s_listen_window);
  window_destroy(s_model_window);
  window_destroy(s_menu_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
