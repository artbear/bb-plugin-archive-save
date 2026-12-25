import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { rpcContract } from "./contract";

function ConfirmCheckout({
  interaction,
  submit,
  cancel,
}: {
  interaction: { title: string; payload: unknown };
  submit(value: { confirmed: true }): Promise<void>;
  cancel(): Promise<void>;
}) {
  const payload =
    interaction.payload && typeof interaction.payload === "object"
      ? (interaction.payload as {
          files?: unknown;
          branches?: unknown;
          fileCount?: unknown;
        })
      : {};
  const files = Array.isArray(payload.files)
    ? payload.files.filter((item): item is string => typeof item === "string")
    : [];
  const branches = Array.isArray(payload.branches)
    ? payload.branches.filter((item): item is string => typeof item === "string")
    : [];
  const fileCount =
    typeof payload.fileCount === "number" ? payload.fileCount : files.length;
  return (
    <div className="grid gap-3 py-1">
      <strong>{interaction.title}</strong>
      <p className="m-0">
        Каталог проекта общий. В коммит попадут текущие незакоммиченные файлы
        {branches.length > 0 ? ` на ветке ${branches.join(", ")}` : ""}
        {fileCount > 0 ? ` (${fileCount})` : ""}.
      </p>
      {files.length > 0 ? (
        <ul className="m-0 pl-5">
          {files.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      ) : null}
      {fileCount > files.length ? (
        <p className="m-0">{`И ещё ${fileCount - files.length} файлов.`}</p>
      ) : null}
      <div className="flex gap-2">
        <Button type="button" onClick={() => void submit({ confirmed: true })}>
          Сохранить
        </Button>
        <Button type="button" variant="outline" onClick={() => void cancel()}>
          Отмена
        </Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.pendingInteraction({
    id: "confirm-checkout",
    component: ConfirmCheckout,
  });
  app.slots.experimental_threadAction({
    id: "archive-save",
    title: "Сохранить и архивировать",
    icon: "Archive",
    group: "4_lifecycle",
    placement: "header",
    useData: () => useRpc<typeof rpcContract>(),
    item: ({ thread, data: rpc }) => {
      if (thread.archivedAt) return null;
      return {
        label: "Сохранить и архивировать",
        detail: "Коммит, push, затем архивация",
        icon: "Archive",
        run: async () => {
          try {
            const result = await rpc.call("run", {
              threadId: thread.id,
              archive: true,
              confirmCheckout: false,
            });
            toast.success(
              result.archived
                ? "Изменения сохранены, тред архивирован"
                : "Изменения сохранены",
            );
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
          }
        },
      };
    },
  });
});
