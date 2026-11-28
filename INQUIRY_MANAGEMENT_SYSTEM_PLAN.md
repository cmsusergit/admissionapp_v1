# Implementation Plan: Inquiry Management & Follow-up Workflow System

## 1. Overview & Objective

This document outlines the end-to-end architecture and implementation plan for the **Inquiry Management System** in the Admission App. The system automates lead capturing, multi-preference branch routing, faculty coordinator assignment, structured communication logging (Close, Forward, Follow-up), and department/campus-wide reporting for Head of Departments (HOD) and Inquiry Coordinators.

---

## 2. Core Requirements & Business Logic

1. **Role Architecture:**
   * **`faculty_coordinator`**: Branch-wise coordinator who interacts with prospective applicants, logs interaction outcomes, sets follow-up reminders, or forwards inquiries.
   * **`inquiry_coordinator`**: Central coordinator with institution-wide visibility across all branches and colleges to oversee lead lifecycles, reassign queues, and view global reports.
   * **`hod`**: Department Head with visibility into all inquiries and coordinator activities scoped to their specific branch(es) or college.
2. **Multi-Branch Handling:**
   * A single faculty coordinator can be mapped to **one or multiple branches** (e.g., handling both *Computer Engineering* and *Information Technology*).
3. **Automated Preference-Based Routing:**
   * When an inquiry is submitted via the public form (`/inquiry/[slug]`), the candidate selects ordered course/branch preferences (1st, 2nd, 3rd priority).
   * The inquiry routes automatically to the **1st preferred branch** with status `open`.
4. **Three Handling Actions for Faculty Coordinators:**
   * **Close:** Closes the inquiry with a mandatory reason (e.g., *Admitted*, *Not Interested*, *Fee Constraint*, *Distance Issue*, *Invalid Contact*) and remarks.
   * **Forward:** Evaluates the candidate's preference list. If a next preferred branch exists, routes the inquiry to that branch queue. If **no further branch exists**, alerts the coordinator and closes the inquiry.
   * **Follow-up:** Sets status to `followup` and **strictly requires entering the next call/contact date and time** along with discussion remarks.
5. **Complete Audit Trail & Record Maintenance:**
   * Every action (status change, call logged, scheduled follow-up, forward from branch A to branch B, closing) is recorded in an immutable activity log table (`inquiry_activity_logs`) to generate detailed historical reports.
6. **Reporting & Monitoring:**
   * HODs and Inquiry Coordinators can filter records by **Open**, **Closed**, **Forwarded**, **Follow-up**, **Converted**, branch, coordinator, and follow-up timeline (Today, Overdue, Upcoming), with full export to Excel (`.xlsx`) and PDF.

---

## 3. Workflow Architecture

### 3.1 State Diagram

```mermaid
stateDiagram-v2
    [*] --> FormSubmitted: Candidate submits /inquiry/[slug]
    FormSubmitted --> OpenInquiry: Auto-assigned to Priority 1 Branch Coordinator(s)
    
    state CoordinatorActions {
        OpenInquiry --> FollowUp: Action: Follow-up (Mandatory Date/Time)
        FollowUp --> FollowUp: Re-contact & Reschedule
        OpenInquiry --> EvaluatingForward: Action: Forward
        FollowUp --> EvaluatingForward: Action: Forward
        OpenInquiry --> Closed: Action: Close (Mandatory Reason)
        FollowUp --> Closed: Action: Close (Mandatory Reason)
    }

    state EvaluatingForward {
        [*] --> CheckPreferences
        CheckPreferences --> ForwardedToNextBranch: Next Preference Exists (Priority N+1)
        CheckPreferences --> ClosedExhausted: No More Preferences
    }

    ForwardedToNextBranch --> OpenInquiry: Appears in Next Branch Coordinator Queue
    ClosedExhausted --> Closed: Auto-closed (Reason: Preferences Exhausted)
    Closed --> [*]
    
    OpenInquiry --> Converted: Student Registers & Pays Admission Fee
    FollowUp --> Converted: Student Registers & Pays Admission Fee
```

### 3.2 Sequence of Operations

```mermaid
sequenceDiagram
    autonumber
    actor Candidate as Prospective Student
    participant Form as Public Inquiry Form
    participant DB as Supabase PostgreSQL
    actor FC1 as Faculty Coordinator (Branch 1)
    actor FC2 as Faculty Coordinator (Branch 2)
    actor HOD as HOD / Inquiry Coordinator

    Candidate->>Form: Submits Inquiry (Pref 1: CE, Pref 2: IT)
    Form->>DB: INSERT into inquiries & preferences (current_branch = CE, status = open)
    DB-->>FC1: Inquiry appears in CE Coordinator Queue
    
    FC1->>DB: Logs Call (Outcome: Student wants IT instead)
    FC1->>DB: Selects "Forward"
    Note over DB: Evaluates next priority (Pref 2: IT found)
    DB->>DB: Updates current_branch = IT, preference_index = 2, status = open
    DB->>DB: Records entry in inquiry_activity_logs (from CE to IT)
    
    DB-->>FC2: Inquiry appears in IT Coordinator Queue
    FC2->>DB: Contacts Student -> Sets "Follow-up" (Date: Tomorrow 11:00 AM)
    DB->>DB: Status = followup, next_followup_at = [Timestamp]
    
    HOD->>DB: Accesses Reports Dashboard
    DB-->>HOD: Displays real-time filtered status (Open, Follow-up, Forwarded, Closed)
```

---

## 4. Database Schema Design

### 4.1 Role Constraints Update

Update the `users_role_check` constraint in `public.users` to include `faculty_coordinator` and `inquiry_coordinator`:

```sql
-- 1. Update Allowed Roles Constraint
ALTER TABLE public.users 
DROP CONSTRAINT IF EXISTS users_role_check;

ALTER TABLE public.users 
ADD CONSTRAINT users_role_check 
CHECK (role IN (
    'student', 
    'deo', 
    'college_auth', 
    'university_auth', 
    'univ_auth', 
    'adm_officer', 
    'fee_collector', 
    'admin', 
    'hod',
    'faculty_coordinator',
    'inquiry_coordinator'
));
```

### 4.2 Multi-Branch Mapping Table (`faculty_coordinator_branches`)

Supports the requirement: **"1 coordinator can handle multiple branches"**:

```sql
CREATE TABLE IF NOT EXISTS public.faculty_coordinator_branches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    college_id UUID REFERENCES public.colleges(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    UNIQUE(user_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_fc_branches_user ON public.faculty_coordinator_branches(user_id);
CREATE INDEX IF NOT EXISTS idx_fc_branches_branch ON public.faculty_coordinator_branches(branch_id);
```

### 4.3 Enhancements to `public.inquiries` Table

Enhance `inquiries` to support routing state, follow-up tracking, and closing audit:

```sql
-- Status enumeration constraint
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='status') THEN
        ALTER TABLE public.inquiries ADD COLUMN status TEXT NOT NULL DEFAULT 'open'
            CHECK (status IN ('open', 'followup', 'forwarded', 'closed', 'converted'));
    END IF;

    -- Tracking active branch preference index (1, 2, 3...)
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='current_preference_index') THEN
        ALTER TABLE public.inquiries ADD COLUMN current_preference_index INTEGER NOT NULL DEFAULT 1;
    END IF;

    -- Current active branch assigned to the inquiry
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='current_branch_id') THEN
        ALTER TABLE public.inquiries ADD COLUMN current_branch_id UUID REFERENCES public.branches(id) ON DELETE SET NULL;
    END IF;

    -- Directly assigned faculty coordinator (optional; pool model or direct assignment)
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='assigned_coordinator_id') THEN
        ALTER TABLE public.inquiries ADD COLUMN assigned_coordinator_id UUID REFERENCES public.users(id) ON DELETE SET NULL;
    END IF;

    -- Mandatory follow-up date and time
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='next_followup_at') THEN
        ALTER TABLE public.inquiries ADD COLUMN next_followup_at TIMESTAMP WITH TIME ZONE;
    END IF;

    -- Last action timestamp
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='last_contacted_at') THEN
        ALTER TABLE public.inquiries ADD COLUMN last_contacted_at TIMESTAMP WITH TIME ZONE;
    END IF;

    -- Closing metadata
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='close_reason') THEN
        ALTER TABLE public.inquiries ADD COLUMN close_reason TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='closing_remarks') THEN
        ALTER TABLE public.inquiries ADD COLUMN closing_remarks TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='closed_at') THEN
        ALTER TABLE public.inquiries ADD COLUMN closed_at TIMESTAMP WITH TIME ZONE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inquiries' AND column_name='closed_by') THEN
        ALTER TABLE public.inquiries ADD COLUMN closed_by UUID REFERENCES public.users(id) ON DELETE SET NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_inquiries_status ON public.inquiries(status);
CREATE INDEX IF NOT EXISTS idx_inquiries_current_branch ON public.inquiries(current_branch_id);
CREATE INDEX IF NOT EXISTS idx_inquiries_next_followup ON public.inquiries(next_followup_at);
CREATE INDEX IF NOT EXISTS idx_inquiries_assigned_coord ON public.inquiries(assigned_coordinator_id);
```

### 4.4 Immutable Activity Audit Log Table (`inquiry_activity_logs`)

Supports the requirement: **"maintain all records to generate detailed reports"**:

```sql
CREATE TABLE IF NOT EXISTS public.inquiry_activity_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inquiry_id UUID NOT NULL REFERENCES public.inquiries(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL REFERENCES public.users(id) ON DELETE SET NULL,
    action_type TEXT NOT NULL CHECK (action_type IN (
        'submitted',
        'viewed',
        'call_logged',
        'followup_scheduled',
        'forwarded',
        'closed',
        'reopened',
        'assigned'
    )),
    from_status TEXT,
    to_status TEXT,
    from_branch_id UUID REFERENCES public.branches(id) ON DELETE SET NULL,
    to_branch_id UUID REFERENCES public.branches(id) ON DELETE SET NULL,
    call_outcome TEXT, -- e.g. 'Interested', 'Call Not Received', 'Requested Callback', 'Discussing with Parents'
    next_followup_at TIMESTAMP WITH TIME ZONE,
    remarks TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inq_logs_inquiry_id ON public.inquiry_activity_logs(inquiry_id);
CREATE INDEX IF NOT EXISTS idx_inq_logs_actor_id ON public.inquiry_activity_logs(actor_id);
CREATE INDEX IF NOT EXISTS idx_inq_logs_created_at ON public.inquiry_activity_logs(created_at);
```

### 4.5 Row-Level Security (RLS) Policies

```sql
ALTER TABLE public.faculty_coordinator_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inquiry_activity_logs ENABLE ROW LEVEL SECURITY;

-- 1. faculty_coordinator_branches Policies
CREATE POLICY "fc_branches_admin_all" ON public.faculty_coordinator_branches
FOR ALL USING (
    (SELECT role FROM public.users WHERE id = auth.uid()) IN ('admin', 'adm_officer', 'inquiry_coordinator')
);

CREATE POLICY "fc_branches_read_own" ON public.faculty_coordinator_branches
FOR SELECT USING (
    user_id = auth.uid() OR
    (SELECT role FROM public.users WHERE id = auth.uid()) IN ('admin', 'adm_officer', 'inquiry_coordinator', 'hod')
);

-- 2. Inquiries: Faculty Coordinator Access Policy
CREATE POLICY "inquiries_fc_branch_access" ON public.inquiries
FOR SELECT USING (
    (SELECT role FROM public.users WHERE id = auth.uid()) = 'faculty_coordinator'
    AND current_branch_id IN (
        SELECT branch_id FROM public.faculty_coordinator_branches WHERE user_id = auth.uid() AND is_active = true
    )
);

CREATE POLICY "inquiries_fc_update" ON public.inquiries
FOR UPDATE USING (
    (SELECT role FROM public.users WHERE id = auth.uid()) = 'faculty_coordinator'
    AND current_branch_id IN (
        SELECT branch_id FROM public.faculty_coordinator_branches WHERE user_id = auth.uid() AND is_active = true
    )
);

-- 3. Inquiries: HOD Access Policy (Scoped to HOD's branches / college)
CREATE POLICY "inquiries_hod_read" ON public.inquiries
FOR SELECT USING (
    EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = auth.uid() AND u.role = 'hod'
        AND (
            (u.hod_scope = 'branch' AND (inquiries.current_branch_id = u.branch_id OR inquiries.current_branch_id IS NULL))
            OR
            (u.hod_scope = 'college' AND EXISTS (
                SELECT 1 FROM public.branches b
                JOIN public.courses c ON b.course_id = c.id
                WHERE b.id = inquiries.current_branch_id AND c.college_id = u.college_id
            ))
        )
    )
);

-- 4. Inquiries: Central Inquiry Coordinator / Admin / Adm Officer Access Policy (Global)
CREATE POLICY "inquiries_global_staff_access" ON public.inquiries
FOR ALL USING (
    (SELECT role FROM public.users WHERE id = auth.uid()) IN ('admin', 'adm_officer', 'inquiry_coordinator')
);

-- 5. Activity Logs: Access Policies
CREATE POLICY "activity_logs_insert_staff" ON public.inquiry_activity_logs
FOR INSERT WITH CHECK (
    actor_id = auth.uid()
);

CREATE POLICY "activity_logs_select_staff" ON public.inquiry_activity_logs
FOR SELECT USING (
    (SELECT role FROM public.users WHERE id = auth.uid()) IN ('admin', 'adm_officer', 'inquiry_coordinator', 'hod')
    OR
    actor_id = auth.uid()
    OR
    EXISTS (
        SELECT 1 FROM public.faculty_coordinator_branches fcb
        JOIN public.inquiries i ON i.id = inquiry_activity_logs.inquiry_id
        WHERE fcb.user_id = auth.uid() AND fcb.branch_id = i.current_branch_id
    )
);
```

---

## 5. Forwarding & Follow-up Logic Specification

### 5.1 Initial Form Submission Logic (`/inquiry/[slug]`)
1. Candidate fills form fields and submits ordered preferences:
   * Preference 1: Course `C1`, Branch `B1` (Priority: 1)
   * Preference 2: Course `C2`, Branch `B2` (Priority: 2)
   * Preference 3: Course `C3`, Branch `B3` (Priority: 3)
2. Backend creates `inquiry`:
   * `current_preference_index = 1`
   * `current_branch_id = B1`
   * `status = 'open'`
3. Backend creates activity log:
   * `action_type = 'submitted'`
   * `to_branch_id = B1`
   * `remarks = 'Inquiry submitted by applicant with 3 branch preferences.'`

### 5.2 Action 1: "Follow-up" Workflow
* **Trigger:** Faculty Coordinator selects **Follow-up** from the action modal.
* **Validation Rules:**
  1. `next_followup_at` is **strictly required**. Must be a valid date and time in the future.
  2. `call_outcome` is required (dropdown options: *Interested - Needs Callback*, *Parent Discussion Pending*, *Document Pending*, *Call Not Answered*, *Fee Query*).
  3. `remarks` is required (minimum 10 characters summarizing discussion).
* **Database Updates:**
  ```typescript
  // Transaction / Batch Update:
  // 1. Update Inquiry
  await supabase.from('inquiries').update({
      status: 'followup',
      next_followup_at: formData.next_followup_at,
      last_contacted_at: new Date().toISOString(),
      assigned_coordinator_id: user.id
  }).eq('id', inquiryId);

  // 2. Insert Log
  await supabase.from('inquiry_activity_logs').insert({
      inquiry_id: inquiryId,
      actor_id: user.id,
      action_type: 'followup_scheduled',
      from_status: currentStatus,
      to_status: 'followup',
      call_outcome: formData.call_outcome,
      next_followup_at: formData.next_followup_at,
      remarks: formData.remarks
  });
  ```

### 5.3 Action 2: "Forward" Workflow
* **Trigger:** Faculty Coordinator selects **Forward** from the action modal.
* **Resolution Algorithm:**
  1. Fetch all preferences for the inquiry:
     ```sql
     SELECT * FROM public.inquiry_preferences 
     WHERE inquiry_id = :inquiry_id 
     ORDER BY priority ASC;
     ```
  2. Determine target priority: `target_priority = current_preference_index + 1`.
  3. Find the preference where `priority = target_priority`:
     * **Condition A: Next Preference Found (`next_pref` exists with `branch_id`):**
       * Set `current_preference_index = target_priority`
       * Set `current_branch_id = next_pref.branch_id`
       * Set `status = 'open'` (so coordinators of the new branch see it as new work)
       * Set `assigned_coordinator_id = NULL` (returns to the new branch pool)
       * Clear `next_followup_at = NULL`
       * Insert `inquiry_activity_logs`:
         * `action_type = 'forwarded'`
         * `from_branch_id = old_branch_id`
         * `to_branch_id = next_pref.branch_id`
         * `remarks = formData.transfer_notes`
       * **Result:** Inquiry vanishes from the current coordinator's active queue and instantly appears in the next branch coordinators' queue!
     * **Condition B: No Further Preference Found (End of preference list or no other branch):**
       * Alert the coordinator in UI:
         > *"No further branch preferences are listed for this applicant. The inquiry will be closed."*
       * Prompt coordinator to enter closing notes.
       * Set `status = 'closed'`
       * Set `close_reason = 'Preferences Exhausted'`
       * Set `closing_remarks = formData.remarks`
       * Set `closed_at = now()`
       * Set `closed_by = user.id`
       * Insert `inquiry_activity_logs` with `action_type = 'closed'`.

### 5.4 Action 3: "Close" Workflow
* **Trigger:** Faculty Coordinator selects **Close** from the action modal.
* **Validation Rules:**
  1. `close_reason` is required (dropdown options: *Admitted / Converted*, *Not Interested*, *Admitted in Other College*, *Fee/Financial Reason*, *Location/Commute Issue*, *Invalid Phone/Email*, *Duplicate Inquiry*).
  2. `closing_remarks` is required.
* **Database Updates:**
  ```typescript
  await supabase.from('inquiries').update({
      status: 'closed',
      close_reason: formData.close_reason,
      closing_remarks: formData.closing_remarks,
      closed_at: new Date().toISOString(),
      closed_by: user.id
  }).eq('id', inquiryId);

  await supabase.from('inquiry_activity_logs').insert({
      inquiry_id: inquiryId,
      actor_id: user.id,
      action_type: 'closed',
      from_status: currentStatus,
      to_status: 'closed',
      call_outcome: formData.close_reason,
      remarks: formData.closing_remarks
  });
  ```

---

## 6. HOD & Central Inquiry Coordinator Reporting System

### 6.1 Role Scopes & Permissions

| Feature / Data View | Faculty Coordinator | Head of Department (HOD) | Inquiry Coordinator / Admin |
| :--- | :--- | :--- | :--- |
| **Data Scope** | Only mapped branches | Department/College branches | Global (All branches & colleges) |
| **Queue Handling** | Yes (Call, Close, Forward, Follow-up) | Read-only & Supervisor notes | Full access & Reassign capability |
| **Status Filter** | Open, Follow-up, Closed | Open, Follow-up, Forwarded, Closed, Converted | All filters + Global aggregation |
| **Activity Timeline** | View logs for mapped branch | View all logs of department | Full audit trail across all branches |
| **Analytics Dashboard** | My branch metrics | Department conversion & workload | University/College comparison reports |
| **Export to Excel / PDF** | Mapped branch records | Department reports | University-wide inquiry reports |

### 6.2 Filter Controls Specification
The reports page (`/inquiry-reports` or `/hod/inquiries`) will feature real-time multi-dimensional filters:
1. **Status Filter:** `All`, `Open`, `Follow-up`, `Forwarded`, `Closed`, `Converted`.
2. **Follow-up Date Filter:**
   * 🔴 **Overdue**: `next_followup_at < NOW()` and `status = 'followup'`
   * 🟡 **Due Today**: `next_followup_at::DATE = CURRENT_DATE`
   * 🟢 **Upcoming**: `next_followup_at > CURRENT_DATE`
   * 📅 **Custom Date Range**
3. **Branch Filter:** Select one or multiple branches (automatically restricted based on user role).
4. **Faculty Coordinator Filter:** Filter by specific staff member assigned.
5. **Academic Year & Date Submitted Filter:** Filter by intake year and lead capture date.
6. **Search Input:** Search across Name, Email, Mobile Number, or Inquiry Reference ID.

### 6.3 KPI Metrics & Summary Cards
* **Total Inquiries Captured**
* **Active Open Leads** (Pending first contact)
* **Pending Follow-ups** (Subdivided into: *Overdue* count & *Today's* count)
* **Forwarded Leads** (Showing cross-branch transfer frequency)
* **Closed Leads** (Breakdown by reason: *Not Interested*, *Other College*, etc.)
* **Conversion Rate (%)** (Inquiries that resulted in confirmed provisional/regular admission)

---

## 7. UI / UX Design & SvelteKit Route Architecture

### 7.1 New & Modified Routes

```
src/routes/
├── admin/
│   └── inquiry-coordinators/          <-- Manage faculty-to-branch mappings
│       ├── +page.server.ts
│       └── +page.svelte
├── faculty/
│   └── inquiries/                     <-- Faculty Coordinator Workspace
│       ├── +page.server.ts
│       ├── +page.svelte
│       └── [id]/                      <-- Detail & Action Drawer
├── hod/
│   └── inquiries/                     <-- HOD Department Monitoring & Reports
│       ├── +page.server.ts
│       ├── +page.svelte
│       └── export/                    <-- Excel / PDF export API
└── inquiry-coordinator/               <-- Central Campus-wide Coordinator
    └── reports/
        ├── +page.server.ts
        └── +page.svelte
```

### 7.2 Navigation Configuration (`src/lib/config/navigation.ts`)
Add entries for the new roles:

```typescript
// Faculty Coordinator Navigation
faculty_coordinator: {
  title: "Faculty Coordinator",
  items: [
    { title: "My Inquiry Queue", href: "/faculty/inquiries", icon: "bi-inbox" },
    { title: "Follow-up Calendar", href: "/faculty/inquiries?tab=followups", icon: "bi-calendar-check" },
    { title: "Handled History", href: "/faculty/inquiries?tab=history", icon: "bi-clock-history" }
  ]
},

// Inquiry Coordinator Navigation
inquiry_coordinator: {
  title: "Inquiry Management",
  items: [
    { title: "All Inquiries", href: "/inquiry-coordinator/inquiries", icon: "bi-people" },
    { title: "Live Reports", href: "/inquiry-coordinator/reports", icon: "bi-bar-chart-line" },
    { title: "Branch Allocation", href: "/admin/inquiry-coordinators", icon: "bi-diagram-3" },
    { title: "Follow-up Tracker", href: "/inquiry-coordinator/followups", icon: "bi-telephone-forward" }
  ]
}
```

### 7.3 Action Modal UI Mockup (Faculty Coordinator)

```
+--------------------------------------------------------------------------+
|  Action Inquiry: John Doe (Phone: +91 98765 43210)                       |
|  Current Branch: Computer Engineering (Preference 1 of 3)                |
+--------------------------------------------------------------------------+
|  Select Action:                                                          |
|  ( ) Follow-up          ( ) Forward to Next Branch        ( ) Close      |
|                                                                          |
|  [If Follow-up Selected]:                                                |
|  * Call Outcome: [ Interested - Needs Parent Call        v ]             |
|  * Next Call Date & Time: [ 2026-11-18 10:30 AM          📅 ] (Mandatory)|
|  * Discussion Remarks:                                                   |
|    [ Student asked about laboratory facilities and bus timings.       ]  |
|                                                                          |
|  [If Forward Selected]:                                                  |
|  * Target Branch: Information Technology (Priority 2 of 3) [AUTO DETECT] |
|  * Transfer Note: [ Student more interested in Software Development.  ]  |
|                                                                          |
|  [If Close Selected]:                                                    |
|  * Close Reason: [ Admitted in Other College             v ]             |
|  * Closing Remarks: [ Joined Govt Engineering College.                ]  |
+--------------------------------------------------------------------------+
|  [ Cancel ]                                           [ Submit Action ]  |
+--------------------------------------------------------------------------+
```

---

## 8. Detailed Report Generation & Exports

### 8.1 Excel Export Structure (`xlsx`)
The generated spreadsheet will contain:
1. **Inquiry Core Details:** Reference No, Submission Date, Candidate Name, Contact Mobile, Email, City/State.
2. **Preference Details:** 1st Choice Branch, 2nd Choice Branch, 3rd Choice Branch.
3. **Current Status & Lifecycle:** Current Active Branch, Overall Status (`open`, `followup`, `forwarded`, `closed`, `converted`).
4. **Follow-up Details:** Scheduled Next Contact Date/Time, Overdue Flag (Yes/No), Assigned Coordinator Name.
5. **Closing Details:** Close Reason, Closing Notes, Closed By, Closed Date.
6. **Activity Count:** Total calls made, total times forwarded.

### 8.2 Chronological History Modal
For any record in the report, clicking **"View History"** opens an offcanvas timeline showing:
* `2026-11-17 10:00 AM` - Form submitted by applicant (Pref: CE -> IT).
* `2026-11-17 11:30 AM` - Called by Prof. Sharma (CE Coordinator) -> Set Follow-up for `2026-11-18 10:00 AM`. Remarks: *"Parent asked for fee structure"*.
* `2026-11-18 10:15 AM` - Called by Prof. Sharma -> Forwarded to Priority 2 (IT). Remarks: *"Candidate opted for IT branch instead"*.
* `2026-11-18 02:00 PM` - Received in IT Queue by Prof. Patel.

---

## 9. Phased Implementation Roadmap

```
+-----------------------------------------------------------------------------+
| Phase 1: Database Migration & RLS Policies                                  |
| - Apply new roles ('faculty_coordinator', 'inquiry_coordinator')            |
| - Create faculty_coordinator_branches table                                 |
| - Add status, branch, and follow-up tracking columns to inquiries           |
| - Create inquiry_activity_logs table & write comprehensive RLS policies      |
+-----------------------------------------------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Phase 2: Coordinator-to-Branch Allocation Management                        |
| - Admin interface to map faculty coordinators to 1 or more branches          |
| - Validation ensuring non-conflicting assignments and easy reassignment     |
+-----------------------------------------------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Phase 3: Public Form Intake & Automatic Branch Routing                       |
| - Update /inquiry/[slug] submit handler to initialize:                      |
|   * current_preference_index = 1                                            |
|   * current_branch_id = 1st preference branch                                |
|   * status = 'open'                                                         |
|   * Log initial 'submitted' activity in inquiry_activity_logs                |
+-----------------------------------------------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Phase 4: Faculty Coordinator Handling Portal & Action Modal                 |
| - Build /faculty/inquiries page scoped to mapped branches                   |
| - Implement Action Modal with Close, Forward, and Follow-up validation:     |
|   * Enforce mandatory next date/time for Follow-up                          |
|   * Execute preference chain traversal for Forwarding (or auto-close)       |
|   * Enforce reason and remarks for Close                                    |
+-----------------------------------------------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Phase 5: HOD & Inquiry Coordinator Monitoring & Reporting                   |
| - Build /hod/inquiries and /inquiry-coordinator/reports                     |
| - Multi-status filtering (Open, Followup, Forwarded, Closed, Converted)     |
| - Filter by Overdue / Today / Upcoming follow-ups                           |
| - Excel (.xlsx) and PDF report download actions                             |
+-----------------------------------------------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Phase 6: Automated Conversion Trigger                                       |
| - Connect application approval trigger to mark matching inquiries as         |
|   'converted' with linked admission number                                  |
+-----------------------------------------------------------------------------+
```

---

## 10. Verification & Test Plan

1. **Multi-Branch Mapping Test:**
   * Assign Faculty A to *Civil Engineering* and *Mechanical Engineering*.
   * Verify Faculty A sees inquiries from both branches and none from *Computer Engineering*.
2. **Initial Routing Test:**
   * Submit inquiry with: Priority 1 = CE, Priority 2 = IT.
   * Verify inquiry initially appears in CE Coordinator queue only.
3. **Follow-up Validation Test:**
   * Attempt to submit Follow-up without selecting date/time -> Verify form validation error.
   * Select tomorrow at 10:00 AM -> Verify status changes to `followup` and appears in *Upcoming Follow-ups* tab.
   * Simulate a past date -> Verify status shows red *Overdue* badge.
4. **Forwarding Chain Test:**
   * On Priority 1 (CE), click Forward -> Verify system identifies Priority 2 (IT) and moves record to IT queue.
   * On Priority 2 (IT), click Forward -> System detects no further preferences, displays notice, and closes record with *Preferences Exhausted*.
5. **HOD & Reporting Access Test:**
   * Login as HOD of Computer Engineering -> Verify visibility of all CE inquiries and logs, without unauthorized visibility into Mechanical Engineering.
   * Login as Inquiry Coordinator -> Verify full visibility across all branches and colleges.
   * Test Excel export with filters applied -> Verify generated `.xlsx` matches filtered results.
