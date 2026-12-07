using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace BakeSmartPatri.Controllers
{
    [Authorize(Roles = "Admin,Supervisor")]
    public class ReportsController : Controller
    {
        public IActionResult Index() => View();
    }
}
