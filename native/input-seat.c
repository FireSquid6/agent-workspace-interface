#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <linux/input-event-codes.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "virtual-keyboard-unstable-v1-client-protocol.h"
#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"

extern const char keymap_us[];
static struct wl_seat *seat;
static struct zwp_virtual_keyboard_v1 *keyboard;
static struct zwlr_virtual_pointer_v1 *pointer;
static bool keys[KEY_MAX + 1];
static bool buttons[3];
static uint32_t modifiers;
static struct zwp_virtual_keyboard_manager_v1 *keyboard_manager;
static struct zwlr_virtual_pointer_manager_v1 *pointer_manager;

static void global(void *data, struct wl_registry *registry, uint32_t name,
                   const char *interface, uint32_t version) {
    (void)data;
    (void)version;
    if (strcmp(interface, "wl_seat") == 0)
        seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    else if (strcmp(interface, "zwp_virtual_keyboard_manager_v1") == 0)
        keyboard_manager = wl_registry_bind(registry, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
    else if (strcmp(interface, "zwlr_virtual_pointer_manager_v1") == 0)
        pointer_manager = wl_registry_bind(registry, name, &zwlr_virtual_pointer_manager_v1_interface, 1);
}

static void removed(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data; (void)registry; (void)name;
}

enum operation { MOTION = 1, BUTTON, SCROLL, KEY, RELEASE };
struct event { uint32_t op, values[4]; };
_Static_assert(sizeof(struct event) == 20, "input wire record");

static uint32_t timestamp(void) {
    struct timespec instant;
    clock_gettime(CLOCK_MONOTONIC, &instant);
    return (uint32_t)(instant.tv_sec * 1000 + instant.tv_nsec / 1000000);
}

static void key(uint32_t code, bool down) {
    if (keys[code] == down) return;
    keys[code] = down;
    zwp_virtual_keyboard_v1_key(keyboard, timestamp(), code, down);
    // Real modifier indices in the compiled pc105 US XKB map.
    uint32_t next = (keys[KEY_LEFTSHIFT] || keys[KEY_RIGHTSHIFT]) |
        ((keys[KEY_LEFTCTRL] || keys[KEY_RIGHTCTRL]) << 2) |
        ((keys[KEY_LEFTALT] || keys[KEY_RIGHTALT]) << 3) |
        ((keys[KEY_LEFTMETA] || keys[KEY_RIGHTMETA]) << 6);
    if (next != modifiers) {
        modifiers = next;
        zwp_virtual_keyboard_v1_modifiers(keyboard, modifiers, 0, 0, 0);
    }
}

static void button(uint32_t index, bool down) {
    if (buttons[index] == down) return;
    buttons[index] = down;
    const uint32_t codes[] = { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT };
    zwlr_virtual_pointer_v1_button(pointer, timestamp(), codes[index], down);
    zwlr_virtual_pointer_v1_frame(pointer);
}

static void release(void) {
    for (uint32_t code = 1; code <= KEY_MAX; ++code) key(code, false);
    for (uint32_t index = 0; index < 3; ++index) button(index, false);
}

static void scroll(uint32_t axis, int32_t steps) {
    if (steps) zwlr_virtual_pointer_v1_axis_discrete(pointer, timestamp(), axis, wl_fixed_from_int(steps * 15), steps);
}

static bool inject(const struct event *event) {
    uint32_t first = le32toh(event->values[0]);
    uint32_t second = le32toh(event->values[1]);
    uint32_t width = le32toh(event->values[2]);
    uint32_t height = le32toh(event->values[3]);
    switch (le32toh(event->op)) {
        case MOTION:
            if (width > 8192 || height > 8192 || first >= width || second >= height) return false;
            zwlr_virtual_pointer_v1_motion_absolute(pointer, timestamp(), first, second, width, height);
            zwlr_virtual_pointer_v1_frame(pointer);
            return true;
        case BUTTON:
            if (first >= 3 || second > 1) return false;
            button(first, second);
            return true;
        case SCROLL: {
            int32_t dx = (int32_t)first, dy = (int32_t)second;
            if (dx < -120 || dx > 120 || dy < -120 || dy > 120) return false;
            zwlr_virtual_pointer_v1_axis_source(pointer, WL_POINTER_AXIS_SOURCE_WHEEL);
            scroll(WL_POINTER_AXIS_HORIZONTAL_SCROLL, dx);
            scroll(WL_POINTER_AXIS_VERTICAL_SCROLL, dy);
            zwlr_virtual_pointer_v1_frame(pointer);
            return true;
        }
        case KEY:
            if (first < 1 || first > KEY_MAX || second > 1) return false;
            key(first, second);
            return true;
        case RELEASE:
            release();
            return true;
    }
    return false;
}

static int listen_input(void) {
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    if (!runtime || snprintf(address.sun_path, sizeof(address.sun_path), "%s/input.sock", runtime) >= (int)sizeof(address.sun_path)) {
        errno = EINVAL;
        return -1;
    }
    int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (listener < 0) return -1;
    if (bind(listener, (struct sockaddr *)&address, sizeof(address)) < 0 || listen(listener, 4) < 0) {
        close(listener);
        return -1;
    }
    return listener;
}

static int serve(struct wl_display *display, int listener) {
    int peer = -1;
    struct event events[64];
    size_t pending = 0;
    while (wl_display_dispatch_pending(display) >= 0) {
        int flushed = wl_display_flush(display);
        if (flushed < 0 && errno != EAGAIN) return 1;
        struct pollfd watches[] = {
            { wl_display_get_fd(display), POLLIN | (flushed < 0 ? POLLOUT : 0), 0 },
            { listener, POLLIN, 0 }, { peer, POLLIN, 0 },
        };
        if (poll(watches, 3, -1) < 0) {
            if (errno == EINTR) continue;
            return 1;
        }
        if (watches[0].revents & (POLLERR | POLLHUP)) return 1;
        if ((watches[0].revents & POLLIN) && wl_display_dispatch(display) < 0) return 1;
        if (peer >= 0 && watches[2].revents) {
            char *buffer = (char *)events;
            ssize_t bytes = read(peer, buffer + pending, sizeof(events) - pending);
            if (bytes <= 0) goto disconnect;
            pending += (size_t)bytes;
            size_t count = pending / sizeof(*events);
            unsigned char replies[64];
            for (size_t index = 0; index < count; ++index) replies[index] = inject(&events[index]);
            if (count && wl_display_roundtrip(display) < 0) return 1;
            if (count && send(peer, replies, count, MSG_DONTWAIT | MSG_NOSIGNAL) != (ssize_t)count) goto disconnect;
            pending %= sizeof(*events);
            memmove(buffer, buffer + count * sizeof(*events), pending);
        }
        if (watches[1].revents & POLLIN) {
            int fresh = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
            if (fresh >= 0 && peer < 0) peer = fresh;
            else if (fresh >= 0) close(fresh);
        }
        continue;
    disconnect:
        close(peer);
        peer = -1;
        pending = 0;
        release();
    }
    return 1;
}

int main(void) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) { perror("Wayland connection"); return 1; }
    struct wl_registry *registry = wl_display_get_registry(display);
    const struct wl_registry_listener registry_listener = {global, removed};
    wl_registry_add_listener(registry, &registry_listener, NULL);
    if (wl_display_roundtrip(display) < 0 || !seat || !keyboard_manager || !pointer_manager) {
        fprintf(stderr, "Required seat/virtual input protocols unavailable\n");
        return 1;
    }
    pointer = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(pointer_manager, seat);
    keyboard = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(keyboard_manager, seat);
    size_t length = strlen(keymap_us) + 1;
    int fd = memfd_create("awi-keymap", MFD_CLOEXEC);
    if (fd < 0 || write(fd, keymap_us, length) != (ssize_t)length) {
        perror("keymap");
        return 1;
    }
    zwp_virtual_keyboard_v1_keymap(keyboard, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, length);
    close(fd);
    if (wl_display_roundtrip(display) < 0) return 1;
    umask(0077);
    int listener = listen_input();
    if (listener < 0) { perror("Private input socket"); return 1; }
    // Keep capabilities present before apps bind input; short-lived injectors race that binding.
    int status = serve(display, listener);
    close(listener);
    wl_display_disconnect(display);
    return status;
}
