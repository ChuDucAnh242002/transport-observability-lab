*** Settings ***
Library           transport_lab_library.py
Suite Setup       Start Dashboard With Verification Failure
Suite Teardown    Stop Local Dashboard

*** Test Cases ***
Failed Verification Rolls Back And Does Not Retry
    ${initial}=    Trigger Site Two Fiber Degradation
    Site Two Should Be Collecting On Route A    ${initial}
    Wait Until Site Two Trial Starts
    Wait Until Backup Capacity Fails Verification
    Wait Until Site Two Trial Rolls Back
    Rolled Back Route Should Not Retry After Backup Recovery
