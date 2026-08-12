# 협업 프로토콜 — society

> **정본은 chofam [`docs/coordination-protocol.md`](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md)다.** 이 문서는 **복사본이 아니다** — 규칙을 여기 옮겨 적으면 두 곳이 어긋나고, 이 생태계가 반복해서 확인한 것이 바로 그것이다.
> **여기 적는 것은 society에 걸리는 것과 지금 상태다.**
> **기준일:** 2026-08-11 · **소관:** chofam(총괄)

---

## 1. 규칙은 정본에 있다

| 절 | 무엇 |
|---|---|
| [§1](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md) | 문서 종류와 **이름 규칙** — 파일명에 자기 저장소 이름을 접두로 붙이지 않는다 |
| [§2](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md) | 질의서 — **수신처·막는 것·기본 가정**을 적고 **회신을 기다리며 멈추지 않는다** |
| [§3](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md) | 회신 — 즉답과 이관을 가른다. **소관이 정본이다.** 자기 오류는 자기가 적는다 |
| [§4](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md) | 작업지시 — 완료 기준은 **검증 가능한 관측**. "할 일 없음"도 지시다 |
| [§5](https://github.com/hs9147/chofam/blob/main/docs/coordination-protocol.md) | 번호와 이력 — **질의서·답변서는 반영 뒤에도 지우지 않는다** |

**위 표는 목차이지 정본이 아니다.** 조항이 필요하면 링크를 따라간다.

---

## 2. society 문서 이름 대조

| 종류 | 규칙 이름 | 이 저장소 | |
|---|---|---|---|
| 업무지시서 | `work-order.md` | 있음 | ✓ |
| 구현 지시서 | `implementation-order.md` | 있음 | ✓ |
| 진행 가능 목록 | `feasible-scope.md` | 있음 | ✓ |
| 생태계 내 위치 | `ecosystem-position.md` | **없음** | **§3 참조** |
| 질의서 · 답변서 | `work-order-inquiry[-n].md` · `-answer[-n].md` | `-inquiry` · `-2` · `-3` · `-5` · `-6` · `-7` · `-8` · `-9` ↔ `-answer` · `-2` · `-3` · `-4` · `-5` · `-6` · `-7` · `-8` · `-9` — **짝 맞음** ✓ | |

**주제 문서(설계·검토·제안)는 규칙 밖이다** — 역사적 접두를 소급 개명하지 않는다. **개명 비용(끊어지는 링크)이 이름 통일의 이득을 넘는 곳에서 멈춘다**(정본 §1).

---

## 3. 지금 어긋나거나 비어 있는 것

**`ecosystem-position.md`가 없다.** 정본 §1이 이 문서를 *"작업 없는 저장소 포함 전원"*으로 적었는데, 실제로 가진 곳은 **paas·a_guild뿐**이다 — 둘 다 지금 요구되는 작업이 없는 저장소다.

→ **읽기가 갈린다.** ① 전원이 가져야 한다 ② 작업 없는 저장소도 빠뜨리지 말라는 뜻이고 `work-order.md`가 있으면 그쪽이 위치를 말한다.

**기본 가정 — ②로 본다.** `work-order.md`가 있는 저장소는 위치가 거기 적혀 있으므로 새로 만들지 않는다. **되돌리기가 싼 쪽이다** — 안 만든 것은 나중에 만들 수 있지만, 만들어 두면 지시서와 두 곳이 같은 말을 하게 된다(정본 §1의 정신). **총괄이 ①이라고 회신하면 그때 만든다.**

**그 밖에 어긋난 것은 없다.** `chofam-society-proposal.md`는 주제 문서이므로 규칙 밖이다.
