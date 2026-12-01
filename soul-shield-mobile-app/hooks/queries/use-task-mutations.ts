import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import type { AddToMyTasksResponse, Category, ManageableSubTask, ManageableTask, Task, TaskInput, TaskUpdateInput } from '@/api/types';
import {
  incrementSubTaskCompletionLocal,
  toggleSubTaskCompletionLocal,
  toggleTaskCompletionLocal,
} from '@/lib/db/completions-repo';
import { getSubTaskByUuid, replaceSubTasksForParentLocal } from '@/lib/db/sub-tasks-repo';
import {
  createTaskLocal,
  deriveTasksForDate,
  getTaskByUuid,
  reorderTasksLocal,
  softDeleteTaskLocal,
  updateTaskLocal,
} from '@/lib/db/tasks-repo';
import { getLocalDb } from '@/lib/db/client';
import { addFixedTaskToMyTasksLocal } from '@/lib/db/add-fixed-task-local';
import { useAuth } from '@/context/auth-context';
import { newUuid } from '@/lib/db/uuid';
import { pullLocalDatabase } from '@/lib/background-sync/pull';
import { todayISODate } from '@/lib/date';
import {
  addTaskToMyTasksMutationFn,
  completeSubTaskMutationFn,
  completeTaskMutationFn,
  createTaskMutationFn,
  deleteTaskMutationFn,
  incrementSubTaskMutationFn,
  incrementTaskMutationFn,
  reorderTasksMutationFn,
  updateTaskMutationFn,
} from '@/lib/mutation-defaults';
import { mutationKeys } from '@/lib/mutation-keys';
import { cancelTaskReminders } from '@/lib/notifications';
import { queryKeys } from '@/lib/query-keys';
import {
  invalidateTaskLists,
  invalidateTaskListsSoon,
  patchSubTaskIncrementInCaches,
  patchSubTaskToggleInCaches,
  patchTaskStatusInCaches,
  scheduleTaskListRefresh,
} from '@/lib/task-cache';
import { refreshAllWidgets } from '@/lib/widget/task-widget';

function findDerivedTask(date: string, taskId: string): Task | undefined {
  return deriveTasksForDate(date).find((t) => t.task_id === taskId);
}

/** The task's reward text, straight from local SQLite (blank = none). */
export function localRewardText(taskId: string): string | undefined {
  const text = getTaskByUuid(taskId)?.rewardText;
  return text && text.trim() ? text : undefined;
}

/** A task's current status as the screen shows it (the shared day list,
 * already optimistically patched), read from local SQLite only when that
 * list isn't cached. */
function currentTaskStatus(queryClient: QueryClient, date: string, taskId: string): Task['status'] | undefined {
  const cached = queryClient.getQueryData<Task[]>(queryKeys.tasks(date))?.find((t) => t.task_id === taskId);
  return cached ? cached.status : findDerivedTask(date, taskId)?.status;
}

/** Shows a task's reward the moment a tap completes it.
 *
 * Why here and not in the push's onSuccess (where it used to be): that only
 * ran once the SERVER confirmed the push, so the reward never appeared
 * offline or in guest mode (pushes are paused/skipped), and online it was
 * lost whenever the tapped card unmounted before the push returned -
 * completing a task moves its card into the "Completed Tasks" section - or
 * another tap started a newer mutation (react-query only runs per-call
 * callbacks for the latest one). A normal task's reward was never passed
 * along at all. The local SQLite write is the source of truth and has
 * already happened when this runs, so the reward is decided from it,
 * synchronously, exactly once per transition into 'completed'. */
export function fireRewardIfCompleted(
  taskId: string,
  wasCompleted: boolean,
  isCompleted: boolean,
  onReward: ((text: string) => void) | undefined
): void {
  if (!onReward || wasCompleted || !isCompleted) return;
  const text = localRewardText(taskId);
  if (text) onReward(text);
}

/** Defaults to today since that's what's on screen when the "+" create flow
 * is used in practice. Returns the uuid synchronously (the local SQLite
 * write happens before this even returns - see lib/db/tasks-repo.ts's
 * createTaskLocal) so a caller like app/task/new.tsx can use it right away
 * (e.g. to schedule reminders) instead of waiting for the push to confirm,
 * which may not happen for a while if offline. */
export function useCreateTask(date: string = todayISODate()) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.create,
    mutationFn: createTaskMutationFn,
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (input: TaskInput, options?: { onError?: (error: unknown) => void }) => {
      const uuid = newUuid();
      createTaskLocal(uuid, {
        title: input.title,
        description: input.description ?? null,
        recurrenceType: input.recurrence_type,
        recurrenceDays: input.recurrence_days,
        categoryUuid: input.category_id ?? null,
        rewardText: input.reward_text ?? null,
        taskType: input.task_type,
        targetCount: input.target_count ?? null,
        durationSeconds: input.duration_seconds ?? null,
        reminderTime: input.reminder_time ?? null,
      });
      if (input.sub_tasks && input.sub_tasks.length > 0) {
        replaceSubTasksForParentLocal(uuid, input.sub_tasks);
      }
      invalidateTaskListsSoon(queryClient);
      mutationMutate({ uuid }, { onError: options?.onError });
      return uuid;
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

export function useUpdateTask(date: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.update,
    mutationFn: updateTaskMutationFn,
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    ({ id, input }: { id: string; input: TaskUpdateInput }, options?: { onError?: (error: unknown) => void }) => {
      updateTaskLocal(id, {
        title: input.title,
        description: input.description ?? undefined,
        recurrenceType: input.recurrence_type,
        recurrenceDays: input.recurrence_days,
        isActive: input.is_active,
        categoryUuid: input.category_id === undefined ? undefined : (input.category_id ?? null),
        rewardText: input.reward_text ?? undefined,
        targetCount: input.target_count,
        durationSeconds: input.duration_seconds,
        reminderTime: input.reminder_time,
      });
      if (input.sub_tasks) {
        replaceSubTasksForParentLocal(id, input.sub_tasks);
      }
      invalidateTaskListsSoon(queryClient);
      mutationMutate({ uuid: id }, { onError: options?.onError });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

export function useDeleteTask(date: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.delete,
    mutationFn: deleteTaskMutationFn,
    onSuccess: (_data, { uuid }: { uuid: string }) => cancelTaskReminders(uuid),
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (id: string, options?: { onError?: (error: unknown) => void }) => {
      softDeleteTaskLocal(id);
      invalidateTaskListsSoon(queryClient);
      mutationMutate({ uuid: id }, { onError: options?.onError });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Toggles a normal task's completion for one date - see
 * lib/db/completions-repo.ts's toggleTaskCompletionLocal for why this is a
 * genuine toggle now (tapping an already-completed task un-completes it),
 * not just an optimistic local patch a real "complete" request used to
 * silently overwrite back. */
export function useCompleteTask() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.complete,
    mutationFn: completeTaskMutationFn,
    onSettled: () => scheduleTaskListRefresh(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (
      { taskId, date }: { taskId: string; date: string },
      options?: {
        /** Runs right away (not after the push) when this toggle completes
         * the task and it has reward text - see fireRewardIfCompleted. */
        onReward?: (text: string) => void;
        onSuccess?: (data: { status: Task['status'] }) => void;
        onError?: (error: unknown) => void;
      }
    ) => {
      const { status, completionUuid } = toggleTaskCompletionLocal(taskId, date);
      // Optimistic first paint — status flips in the cached lists before any
      // refetch (the SQLite write above already happened synchronously).
      patchTaskStatusInCaches(queryClient, date, taskId, status);
      // A toggle that lands on 'completed' always started from not-completed.
      fireRewardIfCompleted(taskId, false, status === 'completed', options?.onReward);
      scheduleTaskListRefresh(queryClient);
      void refreshAllWidgets();
      mutationMutate(
        { completionUuid },
        { onSuccess: () => options?.onSuccess?.({ status }), onError: options?.onError }
      );
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Clones a fixed (is_global) task into the current user's own tasks - see
 * api/tasks.ts's addTaskToMyTasks for why this stays a direct online-only
 * network call rather than going through the local-first sync push.
 * Without an account (guest mode) it copies the task on the device instead
 * (lib/db/add-fixed-task-local.ts) - works offline, uploaded on sign-in. */
export function useAddTaskToMyTasks(date: string) {
  const queryClient = useQueryClient();
  const { token } = useAuth();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.addToMyTasks,
    mutationFn: addTaskToMyTasksMutationFn,
    // The new task/category only exist locally once a sync pull brings them
    // in (see lib/background-sync/pull.ts) - triggered right away here
    // instead of waiting for the next scheduled trigger, so "already_added"
    // reflects correctly without the user needing to background/reopen the
    // app first. Swallowed on failure the same way every other opportunistic
    // pull call site does - the next scheduled trigger still catches it.
    onSuccess: async (_data: AddToMyTasksResponse) => {
      await pullLocalDatabase().catch(() => {});
    },
    onSettled: () => {
      invalidateTaskLists(queryClient);
      queryClient.invalidateQueries({ queryKey: queryKeys.categories });
    },
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (
      sourceTaskUuid: string,
      options?: {
        onSuccess?: (data: AddToMyTasksResponse) => void;
        onError?: (error: unknown) => void;
        onSettled?: () => void;
      }
    ) => {
      if (token) {
        mutationMutate(sourceTaskUuid, options);
        return;
      }
      // Guest: local copy, no network, no offline queue.
      addFixedTaskToMyTasksLocal(sourceTaskUuid)
        .then((data) => options?.onSuccess?.(data))
        .catch((error: unknown) => options?.onError?.(error))
        .finally(() => {
          invalidateTaskLists(queryClient);
          queryClient.invalidateQueries({ queryKey: queryKeys.categories });
          options?.onSettled?.();
        });
    },
    [mutationMutate, queryClient, token]
  );

  return { ...mutation, mutate };
}

/** Reorders the caller's personal tasks within one category (`categoryId`
 * null = "Uncategorized") for the given date's cached list. */
export function useReorderTasks(date: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.reorder,
    mutationFn: reorderTasksMutationFn,
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    ({ categoryId, orderedIds }: { categoryId: string | null; orderedIds: string[] }) => {
      reorderTasksLocal(orderedIds);
      invalidateTaskLists(queryClient);
      mutationMutate({ categoryUuid: categoryId, orderedUuids: orderedIds });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Same reorder, against the unfiltered `myTasks` list (app/reorder/*). */
export function useReorderMyTasks() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.reorder,
    mutationFn: reorderTasksMutationFn,
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    ({ categoryId, orderedIds }: { categoryId: string | null; orderedIds: string[] }) => {
      reorderTasksLocal(orderedIds);
      invalidateTaskLists(queryClient);
      mutationMutate({ categoryUuid: categoryId, orderedUuids: orderedIds });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Reorders one task's sub-tasks (app/reorder/subtasks.tsx) via the same
 * update-task path as useUpdateTask (position is one of the fields
 * replaceSubTasksForParentLocal sets from array order). */
export function useReorderMySubTasks() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.update,
    mutationFn: updateTaskMutationFn,
    onSettled: () => invalidateTaskLists(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    ({ id, input }: { id: string; input: TaskUpdateInput }) => {
      if (input.sub_tasks) replaceSubTasksForParentLocal(id, input.sub_tasks);
      invalidateTaskLists(queryClient);
      mutationMutate({ uuid: id });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Bare, unbuffered push mutation - see hooks/use-task-increment-buffer.ts,
 * which calls this from its debounced flush() with the *accumulated* amount
 * (not per-tap) and a completionUuid whose row already reflects every tap
 * since the last flush (addAmount applies each one to local SQLite the
 * moment it happens). incrementTaskMutationFn (lib/mutation-defaults.ts)
 * only reads that row and pushes - there's no separate onMutate here since
 * the buffer's own addAmount already is one. */
export function useIncrementTask() {
  return useMutation({
    mutationKey: mutationKeys.tasks.increment,
    mutationFn: incrementTaskMutationFn,
  });
}

/** Completing a sub-task optimistically flips just that sub-task and
 * recomputes the parent's derived status locally so it shows immediately. */
export function useCompleteSubTask() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.completeSubTask,
    mutationFn: completeSubTaskMutationFn,
    onSettled: () => scheduleTaskListRefresh(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (
      { taskId, subTaskId, date }: { taskId: string; subTaskId: string; date?: string },
      options?: {
        /** Runs right away when this toggle completes the PARENT (its last
         * open sub-task) and the parent has reward text. */
        onReward?: (text: string) => void;
        onSuccess?: (data: { parent_status: Task['status'] }) => void;
      }
    ) => {
      const effectiveDate = date ?? todayISODate();
      const parentWasCompleted =
        options?.onReward != null && currentTaskStatus(queryClient, effectiveDate, taskId) === 'completed';
      const { status, completionUuid } = toggleSubTaskCompletionLocal(subTaskId, taskId, effectiveDate);
      // Optimistic first paint: sub flips + parent status recomputed in-cache
      // (see lib/task-cache.ts's patchSubTaskInCaches).
      patchSubTaskToggleInCaches(queryClient, {
        date: effectiveDate,
        taskId,
        subTaskId,
        status,
      });
      if (options?.onReward) {
        fireRewardIfCompleted(
          taskId,
          parentWasCompleted,
          currentTaskStatus(queryClient, effectiveDate, taskId) === 'completed',
          options.onReward
        );
      }
      scheduleTaskListRefresh(queryClient);
      void refreshAllWidgets();
      mutationMutate(
        { completionUuid },
        {
          onSuccess: () => {
            const task = findDerivedTask(effectiveDate, taskId);
            options?.onSuccess?.({ parent_status: task?.status ?? 'pending' });
          },
        }
      );
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

/** Same shape as useCompleteSubTask, but bumps progress_count. Applies the
 * increment to local SQLite synchronously here (like every other mutation's
 * onMutate-equivalent - see useCompleteSubTask above), THEN invalidates -
 * previously this invalidated before any local write existed and left the
 * actual write to the mutationFn, so a refetch triggered by anything else
 * (opening the dedicated counter page, a background sync, another mutation
 * elsewhere in the app) in the window before that mutationFn ran would read
 * pre-increment data and appear to have dropped the tap, only for the number
 * to jump once the push eventually settled. Now the row is already correct
 * by the time this returns, so any refetch at any point reflects it. */
export function useIncrementSubTask() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationKey: mutationKeys.tasks.incrementSubTask,
    mutationFn: incrementSubTaskMutationFn,
    onSettled: () => scheduleTaskListRefresh(queryClient),
  });
  const mutationMutate = mutation.mutate;

  const mutate = useCallback(
    (
      { taskId, subTaskId, amount, date }: { taskId: string; subTaskId: string; amount: number; date?: string },
      options?: {
        /** Runs right away when this increment completes the PARENT and the
         * parent has reward text. */
        onReward?: (text: string) => void;
      }
    ) => {
      const effectiveDate = date ?? todayISODate();
      // incrementSubTaskCompletionLocal silently returns a zeroed
      // {progressCount: 0, status: 'pending'} when the local database isn't
      // open yet (pre-native-rebuild device - see lib/db/client.ts's
      // getLocalDb) - applying that below would reset the display instead
      // of incrementing it. Fail loudly instead, same as every other
      // mutation (see lib/mutation-defaults.ts's assertLocalDbAvailable).
      if (!getLocalDb()) {
        throw new Error('Offline database is not ready on this device yet - please update the app to sync changes.');
      }
      const parentWasCompleted =
        options?.onReward != null && currentTaskStatus(queryClient, effectiveDate, taskId) === 'completed';
      const subTask = getSubTaskByUuid(subTaskId);
      const subTargetCount = subTask?.targetCount ?? 0;
      const { completionUuid } = incrementSubTaskCompletionLocal(
        subTaskId,
        taskId,
        effectiveDate,
        amount,
        subTask?.targetCount ?? 0
      );
      // Optimistic first paint: +amount lands in the cached lists instantly
      // (SQLite write above is already synchronous) — see lib/task-cache.ts.
      patchSubTaskIncrementInCaches(queryClient, {
        date: effectiveDate,
        taskId,
        subTaskId,
        amount,
        targetCount: subTargetCount,
      });
      if (options?.onReward) {
        fireRewardIfCompleted(
          taskId,
          parentWasCompleted,
          currentTaskStatus(queryClient, effectiveDate, taskId) === 'completed',
          options.onReward
        );
      }
      scheduleTaskListRefresh(queryClient);
      void refreshAllWidgets();
      mutationMutate({ completionUuid, amount });
    },
    [mutationMutate, queryClient]
  );

  return { ...mutation, mutate };
}

export type { Category, ManageableSubTask, ManageableTask };
