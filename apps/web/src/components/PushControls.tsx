import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { unwrap, useApi, errorText } from "@/lib/api";
import {
  deviceSubscription,
  pushSupport,
  subscribeDevice,
  unsubscribeDevice,
  type PushSupport,
} from "@/lib/push";

export const PUSH_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/push-notifications.md";

const SUPPORT_NOTE: Record<Exclude<PushSupport, "ok">, string> = {
  needs_install:
    "On iPhone, notifications need the installed app: in Safari tap Share, then Add to Home Screen, and open Andy Intelligence from the Home Screen.",
  denied:
    "Notifications are blocked for this app. Allow them in the phone's Settings → Notifications → Andy Intelligence, then come back here.",
  unsupported: "This browser can't show notifications from a web app.",
};

/** The section's reads and writes: the API's status, this device's subscription, on/off/test. */
function usePush(support: PushSupport) {
  const api = useApi();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["push"],
    queryFn: async () => unwrap(await api.GET("/api/push")),
  });
  const device = useQuery({
    queryKey: ["push-device"],
    queryFn: () => deviceSubscription(),
    enabled: support === "ok",
  });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["push"] }),
      queryClient.invalidateQueries({ queryKey: ["push-device"] }),
    ]);
  const turnOn = useMutation({
    mutationFn: async (v: { asked: Promise<NotificationPermission>; publicKey: string }) => {
      const body = await subscribeDevice(v.publicKey, v.asked);
      return unwrap(await api.POST("/api/push/subscribe", { body }));
    },
    onSettled: refresh,
  });
  const turnOff = useMutation({
    mutationFn: async () => {
      const endpoint = await unsubscribeDevice();
      if (endpoint) unwrap(await api.POST("/api/push/unsubscribe", { body: { endpoint } }));
    },
    onSettled: refresh,
  });
  const test = useMutation({
    mutationFn: async () => unwrap(await api.POST("/api/push/test")),
    onSuccess: refresh,
  });
  return { status, device, turnOn, turnOff, test };
}

type Push = ReturnType<typeof usePush>;

/**
 * Settings → Phone and email → Phone notifications (AI-792): turn push on or off for this device
 * and send a test. Real notices (questions, plans) come in AI-192.
 */
export function PushControls({ support = pushSupport() }: { support?: PushSupport }) {
  const push = usePush(support);
  const data = push.status.data;
  return (
    <section
      aria-label="Phone notifications"
      className="space-y-2 rounded-lg border border-border bg-raised p-4"
    >
      <h3 className="font-medium">Phone notifications</h3>
      <p className="text-xs text-muted-foreground">
        Push notifications on this device. For now this sends only a test; notices for questions and
        plans come next.
      </p>
      {data && !data.configured && <NotSetUp />}
      {data?.configured && support !== "ok" && (
        <p role="note" className="text-sm">
          {SUPPORT_NOTE[support]}
        </p>
      )}
      {data?.configured && support === "ok" && push.device.isSuccess && (
        <DeviceControls
          push={push}
          on={push.device.data !== null}
          devices={data.devices}
          publicKey={data.publicKey ?? ""}
        />
      )}
    </section>
  );
}

function NotSetUp() {
  return (
    <p role="note" className="text-sm">
      Phone notifications are not set up yet: Andy adds the VAPID key and applies Terraform (
      <a
        href={PUSH_RUNBOOK}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2"
      >
        push setup steps
      </a>
      ).
    </p>
  );
}

function DeviceControls(props: { push: Push; on: boolean; devices: number; publicKey: string }) {
  const { push, on, devices } = props;
  return (
    <>
      <p className="text-sm">
        {on ? "On for this device." : "Off for this device."}{" "}
        <span className="text-muted-foreground">
          {devices} device{devices === 1 ? "" : "s"} on in all.
        </span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {on ? (
          <>
            <ActionButton
              mutation={push.test}
              pending="Sending…"
              done={(r) =>
                r.sent > 0
                  ? `Sent to ${r.sent} device${r.sent === 1 ? "" : "s"}.`
                  : "Not delivered: turn notifications off and on again."
              }
              size="sm"
              variant="outline"
              className="max-sm:h-11"
            >
              Send test notification
            </ActionButton>
            <ActionButton
              mutation={push.turnOff}
              pending="Turning off…"
              done={false}
              size="sm"
              variant="outline"
              className="max-sm:h-11"
            >
              Turn off
            </ActionButton>
          </>
        ) : (
          <TurnOn push={push} publicKey={props.publicKey} />
        )}
      </div>
    </>
  );
}

function TurnOn({ push, publicKey }: { push: Push; publicKey: string }) {
  const { turnOn } = push;
  return (
    <>
      <Button
        size="sm"
        className="max-sm:h-11"
        disabled={turnOn.isPending}
        onClick={() =>
          // eslint-disable-next-line no-restricted-syntax -- iOS shows the permission prompt only when it starts in the tap's own handler, which ActionButton can't do; pending and error show here
          turnOn.mutate({ asked: Notification.requestPermission(), publicKey })
        }
      >
        {turnOn.isPending ? "Turning on…" : "Turn on notifications"}
      </Button>
      {turnOn.error && (
        <span role="alert" className="text-sm text-destructive">
          {errorText(turnOn.error)}
        </span>
      )}
    </>
  );
}
