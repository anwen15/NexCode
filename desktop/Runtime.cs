using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Threading;

namespace NexCode
{
    // JSON names match the DTOs emitted by src/desktop.js. No JavaScript runs in the window.
    public class State
    {
        public string project, projectId, instance, busy, poolVersion;
        public int revision, policyVersion;
        public bool live, archived, workerInput;
        public string[] accounts;
        public ManagedAccount[] managedAccounts;
        public Repository[] repositories;
        public ProjectRule[] projectRules;
        public Work[] plan;
        public Session[] sessions;
        public Session session;
    }

    public class Session
    {
        public ContextUsage context;
        public string id, title, status, kind, runId, goal, finalId, account, turnStatus;
        public int eventSequence, planVersion, controlSequence;
        public bool waitingForQuota, autonomous;
        public InboxItem[] inbox;
        public ProjectRule candidate;
        public ChangeSet changes;
        public Work[] tasks;
        public Cluster cluster;
        public Message[] messages;
    }

    public class InboxItem
    {
        public string id, kind, taskId, state, body, progress, reason, answer, by, peer;
        public bool canReturn;
        public int revision;
        public string[] targets;
    }

    public class Cluster
    {
        public string projectId, runId;
        public int activeCount, sequence;
        public Role[] roles;
    }

    public class Role
    {
        public string roleId, taskId, kind, state, agentId, dispatchId, account;
        public Attempt[] history;
    }

    public class Attempt
    {
        public string agentId, dispatchId, account, state, phase, stopReason, endedAt, sessionId;
        public int? reportVersion, generation;
    }

    public class ProjectRule
    {
        public string topic, body;
        public int version, policyVersion;
    }

    public class ContextUsage
    {
        public int generation;
        public long? used, capacity, threshold, version;
        public int? restoredVersion;
        public string recovery;
        public bool compacted;
        public string state;
    }

    public class CostEstimate
    {
        public int? primary, secondary, buffer;
    }

    public class Handoff
    {
        public string original, successor, cause, state;
        public int epoch;
        public int? progressVersion;
    }

    public class Work
    {
        public Handoff handoff;
        public CostEstimate budget, estimate;
        public ContextUsage context;
        public TaskCost[] costs;
        public bool automatic, coordinator;
        public int round;
        public string title, acceptance, deliverable, review, replyTo;
        public string[] evidence;
        public string allocation;
        public string id, agent, account, prompt, status, dispatchId, output, error;
        public string sessionId;
        public bool canSteer;
        public Message[] messages;
        public string[] dependsOn, blockedBy;
        public Source[] inputs;
    }

    public class Source { public string id, dispatchId; }
    public class Message { public string role, text, delivery; }
    public class ManagedAccount
    {
        public QuotaSnapshot quota;
        public string agent, account, accountId, state, health, occupancy, interruptedOperation;
        public string[] sharedWith;
        public int bindingVersion, poolWeight;
        public bool identityVerified;
    }
    public class QuotaSnapshot
    {
        public string status;
        public long checkedAt;
        public long? observedAt, inventoryAt;
        public bool blocked, unavailable, expired, partial;
        public LimitBucket[] buckets;
        public Inventory inventory;
    }
    public class LimitBucket { public string limitId, reason; public LimitWindow[] windows; }
    public class LimitWindow
    {
        public double usedPercent;
        public long windowDurationMins, resetsAt;
        public Balance balance;
        public string type;
    }
    public class Balance { public double used, available, pending, reserved; }
    public class TaskCost
    {
        public string slot, source;
        public int count, learnable;
        public long minutes, resets;
        public long? ended, started;
        public double future, pending, buffer, floor;
        public double? predicted, actual, delta, low, high;
    }
    public class Inventory { public string[] models; public ServiceInfo[] servers; }
    public class ServiceInfo { public string name; public int tools; public bool connected; }
    public class Reply { public State state; public string accepted, error, fatal, accountResult, waitingForHost; public bool invalidated, accountFailed; }

    sealed class Runtime : IDisposable
    {
        readonly Process child = new Process();
        readonly StreamWriter writer;
        readonly JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
        bool closing;

        public Runtime(string home, string project, bool live, string plan, Dispatcher dispatcher, Action<Reply> receive, string testHome)
        {
            string dir = Path.Combine(home, "runtime");
            string arguments = "\"" + Path.Combine(dir, "src", "desktop.js") + "\"";
            if (live) arguments += " --live";
            if (plan != null) arguments += " --plan \"" + Path.GetFullPath(plan) + "\"";
            var info = new ProcessStartInfo(Path.Combine(dir, "node.exe"), arguments) {
                WorkingDirectory = project, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false)
            };
            info.EnvironmentVariables.Remove("NODE_OPTIONS");
            info.EnvironmentVariables.Remove("NODE_PATH");
            if (testHome != null) info.EnvironmentVariables["USERPROFILE"] = info.EnvironmentVariables["HOME"] = testHome;
            child.StartInfo = info;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (closing || dispatcher.HasShutdownStarted) return;
                dispatcher.BeginInvoke(new Action(delegate {
                    if (closing) return;
                    if (e.Data == null) { receive(new Reply { fatal = "本地 Runtime 已退出，请重新打开客户端。" }); return; }
                    Reply reply;
                    try { reply = serializer.Deserialize<Reply>(e.Data); }
                    catch (Exception ex) { reply = new Reply { fatal = "运行记录解析失败：" + ex.Message }; }
                    receive(reply);
                }));
            };
            child.Start();
            writer = new StreamWriter(child.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
            child.BeginErrorReadLine(); // Drain CLI diagnostics without copying them into the chat.
            child.BeginOutputReadLine();
        }

        public void Send(object message)
        {
            writer.WriteLine(serializer.Serialize(message));
        }

        public void Dispose()
        {
            closing = true;
            try { writer.Close(); } catch (IOException) { }
            child.Dispose();
        }
    }
}
